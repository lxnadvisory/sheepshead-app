-- Shed scheduling & texting (Dec 4, 2026).
--
-- Everything lives in ss_ tables with RLS on and NO policies: the browser never
-- reads them directly. All access goes through the functions below:
--   * ss_*        player functions, called with the player's personal link token (anon)
--   * ss_admin_*  organizer functions, only for the signed-in Shed account (PIN)
--   * ss_srv_*    server functions for /api/*, checked against a shared secret
--   * ss_tick()   run by pg_cron every 10 minutes (reminders, payment checks)
-- Texts are only ever queued in ss_outbox. Nothing is sent unless the setting
-- texting_mode = 'live' AND the member opted in.
-- Never touches pb_ tables. Reads players / sessions / hands, never writes them.

-- ── Tables ────────────────────────────────────────────────────────────────────

create table if not exists public.ss_settings (
  key   text primary key,
  value jsonb not null
);

create table if not exists public.ss_members (
  id            uuid primary key default gen_random_uuid(),
  player_id     uuid unique references public.players(id) on delete set null,
  name          text not null,                 -- first name / call-me name used in texts
  phone         text,                          -- only for people with no players row; else players.phone wins
  token         text not null unique default replace(replace(rtrim(encode(extensions.gen_random_bytes(12), 'base64'), '='), '+', '-'), '/', '_'),
  sms_status    text not null default 'none' check (sms_status in ('none', 'opted_in', 'opted_out')),
  opted_in_at   timestamptz,
  is_admin      boolean not null default false,
  active        boolean not null default true,
  pay_note      text not null default '',     -- how to pay them if not Venmo, e.g. 'cash' or 'Zelle 608-555-1234'
  created_at    timestamptz not null default now()
);

create table if not exists public.ss_venues (
  id               uuid primary key default gen_random_uuid(),
  name             text not null unique,
  address          text not null default '',
  owner_member_id  uuid references public.ss_members(id) on delete set null,  -- null = anyone can schedule here
  sort             int not null default 0
);

create table if not exists public.ss_circles (
  owner_id   uuid not null references public.ss_members(id) on delete cascade,
  member_id  uuid not null references public.ss_members(id) on delete cascade,
  source     text not null default 'auto',
  primary key (owner_id, member_id),
  check (owner_id <> member_id)
);

create table if not exists public.ss_games (
  id              uuid primary key default gen_random_uuid(),
  starts_at       timestamptz not null,
  venue_id        uuid references public.ss_venues(id) on delete set null,
  started_by      uuid references public.ss_members(id) on delete set null,
  status          text not null default 'open' check (status in ('open', 'on', 'cancelled', 'done')),
  min_seats       int not null default 5,
  max_seats       int not null default 7,
  note            text not null default '',
  wave            int not null default 1,
  short_alert_at  timestamptz,
  reminded_at     timestamptz,
  created_at      timestamptz not null default now()
);

create table if not exists public.ss_invites (
  game_id       uuid not null references public.ss_games(id) on delete cascade,
  member_id     uuid not null references public.ss_members(id) on delete cascade,
  wave          int not null default 1,
  response      text not null default 'invited' check (response in ('invited', 'yes', 'maybe', 'no', 'waitlist')),
  invited_at    timestamptz not null default now(),
  responded_at  timestamptz,
  primary key (game_id, member_id)
);

create table if not exists public.ss_outbox (
  id          bigserial primary key,
  member_id   uuid references public.ss_members(id) on delete set null,
  to_phone    text,
  kind        text not null,
  body        text not null,
  game_id     uuid references public.ss_games(id) on delete set null,
  status      text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'failed', 'test', 'skipped')),
  skip_reason text,
  not_before  timestamptz not null default now(),
  created_at  timestamptz not null default now(),
  sent_at     timestamptz,
  twilio_sid  text,
  error       text
);

create table if not exists public.ss_inbox (
  id           bigserial primary key,
  from_phone   text not null,
  member_id    uuid references public.ss_members(id) on delete set null,
  body         text not null,
  intent       text,
  reply        text,
  actions      jsonb,
  preview      boolean not null default false,
  received_at  timestamptz not null default now()
);

create table if not exists public.ss_nights (
  night_date   date primary key,
  session_ids  uuid[] not null,
  settled_at   timestamptz not null default now()
);

create table if not exists public.ss_debts (
  id          uuid primary key default gen_random_uuid(),
  night_date  date not null references public.ss_nights(night_date) on delete cascade,
  from_member uuid references public.ss_members(id) on delete set null,
  to_member   uuid references public.ss_members(id) on delete set null,
  from_player uuid not null,
  to_player   uuid not null,
  amount      numeric(10,2) not null,
  code        text not null,
  status      text not null default 'open' check (status in ('open', 'claimed', 'paid', 'disputed', 'forgiven')),
  asked_count int not null default 0,
  last_asked  timestamptz,
  claimed_at  timestamptz,
  created_at  timestamptz not null default now()
);

create index if not exists ss_invites_member on public.ss_invites(member_id);
create index if not exists ss_outbox_due on public.ss_outbox(status, not_before);
create index if not exists ss_debts_from on public.ss_debts(from_member, status);
create index if not exists ss_games_starts on public.ss_games(starts_at);

do $$
declare t text;
begin
  foreach t in array array['ss_settings','ss_members','ss_venues','ss_circles','ss_games','ss_invites','ss_outbox','ss_inbox','ss_nights','ss_debts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

insert into public.ss_settings(key, value) values
  ('texting_mode', '"test"'),            -- off | test | live. Jake: nothing is sent until he reviews.
  ('site_url', '"https://sheepshead-app.vercel.app"'),
  ('settle_from', to_jsonb(current_date)),  -- nights before this are never texted about
  ('quiet_start', '21'), ('quiet_end', '9'),
  ('server_secret', to_jsonb(encode(extensions.gen_random_bytes(24), 'hex')))
on conflict (key) do nothing;

-- ── Helpers ───────────────────────────────────────────────────────────────────

create or replace function public.ss_setting(p_key text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select value from public.ss_settings where key = p_key
$$;

create or replace function public.ss_secret_ok(p_secret text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(p_secret, '') <> '' and p_secret = (select value #>> '{}' from public.ss_settings where key = 'server_secret')
$$;

create or replace function public.ss_norm_phone(p text) returns text
language plpgsql immutable set search_path = '' as $$
declare d text := regexp_replace(coalesce(p, ''), '\D', '', 'g');
begin
  if length(d) = 10 then return '+1' || d; end if;
  if length(d) = 11 and left(d, 1) = '1' then return '+' || d; end if;
  return null;
end $$;

create or replace function public.ss_member_phone(p_member uuid) returns text
language sql stable security definer set search_path = '' as $$
  select public.ss_norm_phone(coalesce(nullif(p.phone, ''), m.phone))
  from public.ss_members m left join public.players p on p.id = m.player_id
  where m.id = p_member
$$;

create or replace function public.ss_member_name(p_member uuid) returns text
language sql stable security definer set search_path = '' as $$
  select name from public.ss_members where id = p_member
$$;

create or replace function public.ss_member_by_token(p_token text) returns public.ss_members
language plpgsql stable security definer set search_path = '' as $$
declare m public.ss_members;
begin
  select * into m from public.ss_members where token = p_token and active;
  if not found then raise exception 'Unknown link' using errcode = 'P0002'; end if;
  return m;
end $$;

create or replace function public.ss_local(p timestamptz) returns timestamp
language sql immutable set search_path = '' as $$ select p at time zone 'America/Chicago' $$;

-- 'Thu 12/11 7pm'
create or replace function public.ss_when(p timestamptz) returns text
language sql immutable set search_path = '' as $$
  select to_char(p at time zone 'America/Chicago', 'Dy FMMM/FMDD ')
      || lower(regexp_replace(to_char(p at time zone 'America/Chicago', 'FMHH12:MIAM'), ':00', ''))
$$;

create or replace function public.ss_link(p_member uuid) returns text
language sql stable security definer set search_path = '' as $$
  select (select value #>> '{}' from public.ss_settings where key = 'site_url') || '/p/' || token
  from public.ss_members where id = p_member
$$;

-- Queue one text. Kinds sent during quiet hours wait until morning.
create or replace function public.ss_queue(p_member uuid, p_kind text, p_body text, p_game uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  m public.ss_members;
  ph text := public.ss_member_phone(p_member);
  local_now timestamp := now() at time zone 'America/Chicago';
  qs int := coalesce((public.ss_setting('quiet_start') #>> '{}')::int, 21);
  qe int := coalesce((public.ss_setting('quiet_end') #>> '{}')::int, 9);
  nb timestamptz := now();
  st text := 'queued';
  why text;
begin
  select * into m from public.ss_members where id = p_member;
  if not found then return; end if;
  if not m.active then st := 'skipped'; why := 'inactive';
  elsif m.sms_status <> 'opted_in' then st := 'skipped'; why := case m.sms_status when 'opted_out' then 'opted out' else 'not opted in' end;
  elsif ph is null then st := 'skipped'; why := 'no phone';
  end if;
  if p_kind in ('invite', 'widen', 'pay', 'pay_ask', 'short', 'paid_notice')
     and (extract(hour from local_now) >= qs or extract(hour from local_now) < qe) then
    nb := (date_trunc('day', local_now) + case when extract(hour from local_now) >= qs then interval '1 day' else interval '0' end
           + make_interval(hours => qe)) at time zone 'America/Chicago';
  end if;
  -- plain GSM text only: straighten quotes, drop anything else non-ASCII
  p_body := regexp_replace(translate(p_body, '‘’“”–—…', '''''""--.'), '[^\x20-\x7E\n]', '', 'g');
  insert into public.ss_outbox(member_id, to_phone, kind, body, game_id, status, skip_reason, not_before)
  values (p_member, ph, p_kind, p_body, p_game, st, why, nb);
end $$;

create or replace function public.ss_text_admins(p_body text, p_game uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in select id from public.ss_members where is_admin and active loop
    perform public.ss_queue(r.id, 'admin', p_body, p_game);
  end loop;
end $$;

create or replace function public.ss_names(p_game uuid, p_response text) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(string_agg(m.name, ', ' order by i.responded_at nulls last, m.name), '')
  from public.ss_invites i join public.ss_members m on m.id = i.member_id
  where i.game_id = p_game and i.response = p_response
$$;

create or replace function public.ss_count(p_game uuid, p_response text) returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.ss_invites where game_id = p_game and response = p_response
$$;

create or replace function public.ss_game_title(p_game uuid) returns text
language sql stable security definer set search_path = '' as $$
  select public.ss_when(g.starts_at) || coalesce(' at ' || v.name, '')
  from public.ss_games g left join public.ss_venues v on v.id = g.venue_id where g.id = p_game
$$;

-- Everything one viewer may see about a game. Names only, never phones.
create or replace function public.ss_game_json(p_game uuid, p_viewer uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', g.id, 'starts_at', g.starts_at, 'when', public.ss_when(g.starts_at), 'status', g.status,
    'min', g.min_seats, 'max', g.max_seats, 'note', g.note, 'wave', g.wave,
    'venue', jsonb_build_object('id', v.id, 'name', v.name, 'address', v.address),
    'started_by', jsonb_build_object('id', s.id, 'name', s.name),
    'mine', g.started_by = p_viewer,
    'my_response', (select response from public.ss_invites where game_id = g.id and member_id = p_viewer),
    'yes', public.ss_count(g.id, 'yes'),
    'people', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'response', i.response, 'wave', i.wave)
                         order by array_position(array['yes','waitlist','maybe','invited','no'], i.response), i.responded_at nulls last, m.name)
                        from public.ss_invites i join public.ss_members m on m.id = i.member_id where i.game_id = g.id), '[]')
  )
  from public.ss_games g
  left join public.ss_venues v on v.id = g.venue_id
  left join public.ss_members s on s.id = g.started_by
  where g.id = p_game
$$;

-- ── Core game rules (internal; callers check who may do what) ─────────────────

-- Move waitlisters into open seats, then flip the game "on" when it reaches min.
create or replace function public.ss__fill(p_game uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  g public.ss_games;
  r record;
  title text;
begin
  select * into g from public.ss_games where id = p_game for update;
  if g.status not in ('open', 'on') then return; end if;
  title := public.ss_game_title(p_game);
  for r in select member_id from public.ss_invites where game_id = p_game and response = 'waitlist'
           order by responded_at limit greatest(g.max_seats - public.ss_count(p_game, 'yes'), 0) loop
    update public.ss_invites set response = 'yes', responded_at = now() where game_id = p_game and member_id = r.member_id;
    perform public.ss_queue(r.member_id, 'promoted', 'A seat opened up: you''re in for Sheepshead ' || title || '. Reply N if you can''t make it.', p_game);
  end loop;
  if g.status = 'open' and public.ss_count(p_game, 'yes') >= g.min_seats then
    update public.ss_games set status = 'on' where id = p_game;
    for r in select member_id from public.ss_invites where game_id = p_game and response = 'yes' loop
      perform public.ss_queue(r.member_id, 'game_on',
        'Game on! Sheepshead ' || title || ': ' || public.ss_names(p_game, 'yes') || '. Details: ' || public.ss_link(r.member_id), p_game);
    end loop;
    if g.started_by is not null and not exists (select 1 from public.ss_members where id = g.started_by and is_admin) then
      perform public.ss_text_admins('FYI game on ' || title || ': ' || public.ss_names(p_game, 'yes'), p_game);
    end if;
  end if;
end $$;

-- In / Maybe / Out. A Yes on a full game goes to the waitlist; a Yes who drops
-- frees the seat for the first waitlister; below min the starter is told.
create or replace function public.ss__respond(p_member uuid, p_game uuid, p_resp text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  g public.ss_games;
  prev text;
  final text := p_resp;
  yes_before int;
begin
  if p_resp not in ('yes', 'maybe', 'no') then raise exception 'Bad response'; end if;
  select * into g from public.ss_games where id = p_game for update;
  if not found then raise exception 'No such game'; end if;
  if g.status not in ('open', 'on') or g.starts_at < now() - interval '3 hours' then
    raise exception 'That game is closed';
  end if;
  select response into prev from public.ss_invites where game_id = p_game and member_id = p_member;
  yes_before := public.ss_count(p_game, 'yes');
  if p_resp = 'yes' and coalesce(prev, '') <> 'yes' and yes_before >= g.max_seats then final := 'waitlist'; end if;
  if prev = 'waitlist' and p_resp = 'yes' then final := 'waitlist'; end if;
  insert into public.ss_invites(game_id, member_id, wave, response, responded_at)
  values (p_game, p_member, g.wave, final, now())
  on conflict (game_id, member_id) do update set response = excluded.response, responded_at = now();

  if prev = 'yes' and final <> 'yes' then
    perform public.ss__fill(p_game);
    if g.status = 'on' and public.ss_count(p_game, 'yes') < g.min_seats then
      update public.ss_games set status = 'open' where id = p_game;
      if g.started_by is not null and g.started_by <> p_member then
        perform public.ss_queue(g.started_by, 'short',
          public.ss_member_name(p_member) || ' dropped. ' || public.ss_count(p_game, 'yes') || ' in for ' || public.ss_game_title(p_game)
          || '. Reply MORE to ask more people, or CANCEL.', p_game);
      end if;
    end if;
  elsif final = 'yes' then
    perform public.ss__fill(p_game);
  end if;
  if final = 'waitlist' and coalesce(prev, '') <> 'waitlist' then
    perform public.ss_queue(p_member, 'waitlist', 'It''s full for ' || public.ss_game_title(p_game) || ', so you''re on the waitlist. We''ll text you if a seat opens.', p_game);
  end if;
  return jsonb_build_object('response', final, 'game', public.ss_game_json(p_game, p_member));
end $$;

create or replace function public.ss__invite(p_game uuid, p_members uuid[], p_wave int) returns int
language plpgsql security definer set search_path = '' as $$
declare
  g public.ss_games;
  r record;
  n int := 0;
  starter text;
  ins text;
begin
  select * into g from public.ss_games where id = p_game;
  starter := coalesce(public.ss_member_name(g.started_by), 'Someone');
  for r in select m.id from public.ss_members m
           where m.id = any(p_members) and m.active
             and not exists (select 1 from public.ss_invites i where i.game_id = p_game and i.member_id = m.id) loop
    insert into public.ss_invites(game_id, member_id, wave) values (p_game, r.id, p_wave);
    ins := public.ss_names(p_game, 'yes');
    perform public.ss_queue(r.id, case when p_wave = 1 then 'invite' else 'widen' end,
      'Sheepshead ' || public.ss_game_title(p_game) || ', started by ' || starter || '. In so far: '
      || coalesce(nullif(ins, ''), 'nobody yet') || '. You in? Reply Y, N or M, or tap ' || public.ss_link(r.id), p_game);
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.ss__can_use_venue(p_member uuid, p_venue uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.ss_venues v where v.id = p_venue
                 and (v.owner_member_id is null or v.owner_member_id = p_member))
      or exists (select 1 from public.ss_members where id = p_member and is_admin)
$$;

create or replace function public.ss__start_game(p_member uuid, p_starts_at timestamptz, p_venue uuid,
  p_note text default '', p_invite uuid[] default null, p_max int default 7) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  gid uuid;
  invitees uuid[];
begin
  if p_starts_at < now() - interval '1 hour' then raise exception 'That time has already passed'; end if;
  if p_starts_at > now() + interval '120 days' then raise exception 'Pick a date within the next few months'; end if;
  if p_venue is null or not public.ss__can_use_venue(p_member, p_venue) then
    raise exception 'Only the host can schedule a game at that place';
  end if;
  insert into public.ss_games(starts_at, venue_id, started_by, note, max_seats)
  values (p_starts_at, p_venue, p_member, coalesce(p_note, ''), least(greatest(coalesce(p_max, 7), 5), 14))
  returning id into gid;
  insert into public.ss_invites(game_id, member_id, wave, response, responded_at) values (gid, p_member, 1, 'yes', now());
  invitees := coalesce(p_invite, array(select member_id from public.ss_circles where owner_id = p_member));
  perform public.ss__invite(gid, invitees, 1);
  if not exists (select 1 from public.ss_members where id = p_member and is_admin) then
    perform public.ss_text_admins(public.ss_member_name(p_member) || ' started a game: ' || public.ss_game_title(gid), gid);
  end if;
  return public.ss_game_json(gid, p_member);
end $$;

-- Ask the next group: wave 2 = circles of everyone already in; wave 3+ = everyone active.
create or replace function public.ss__widen(p_game uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  g public.ss_games;
  people uuid[];
begin
  select * into g from public.ss_games where id = p_game for update;
  if g.status not in ('open', 'on') then raise exception 'That game is closed'; end if;
  if g.wave = 1 then
    people := array(select distinct c.member_id from public.ss_circles c
                    join public.ss_invites i on i.member_id = c.owner_id and i.game_id = p_game and i.response = 'yes');
  end if;
  if people is null or cardinality(people) = 0
     or not exists (select 1 from unnest(people) x where not exists (select 1 from public.ss_invites i where i.game_id = p_game and i.member_id = x)) then
    people := array(select id from public.ss_members where active);
  end if;
  update public.ss_games set wave = wave + 1 where id = p_game;
  return public.ss__invite(p_game, people, g.wave + 1);
end $$;

create or replace function public.ss__cancel(p_game uuid, p_by uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  update public.ss_games set status = 'cancelled' where id = p_game and status in ('open', 'on');
  if not found then raise exception 'That game is already closed'; end if;
  for r in select member_id from public.ss_invites where game_id = p_game and response in ('yes', 'maybe', 'waitlist', 'invited')
           and member_id is distinct from p_by loop
    perform public.ss_queue(r.member_id, 'cancel', 'Sheepshead ' || public.ss_game_title(p_game) || ' is cancelled.', p_game);
  end loop;
end $$;

-- Up to 8 people this member has shared the most tables with.
create or replace function public.ss__auto_circle(p_member uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  pid text := (select player_id::text from public.ss_members where id = p_member);
  n int;
begin
  if pid is null then return 0; end if;
  insert into public.ss_circles(owner_id, member_id, source)
  select p_member, m.id, 'auto'
  from (select o as other, count(*) c from public.sessions s, unnest(s.seat_order) o
        where pid = any(s.seat_order) and o <> pid group by o order by c desc limit 8) t
  join public.ss_members m on m.player_id::text = t.other and m.active
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.ss__debt_claim(p_member uuid, p_debt uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d public.ss_debts;
begin
  update public.ss_debts set status = 'claimed', claimed_at = now()
  where id = p_debt and from_member = p_member and status in ('open', 'disputed') returning * into d;
  if not found then raise exception 'Nothing open to mark'; end if;
  if d.to_member is not null then
    perform public.ss_queue(d.to_member, 'paid_notice',
      public.ss_member_name(p_member) || ' says they paid you $' || trim(to_char(d.amount, 'FM999990.00')) || ' for Shed '
      || to_char(d.night_date, 'FMMM/FMDD') || '. Reply NOTPAID if it never came.');
  end if;
  return to_jsonb(d);
end $$;

create or replace function public.ss__debt_received(p_member uuid, p_debt uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d public.ss_debts;
begin
  update public.ss_debts set status = 'paid'
  where id = p_debt and to_member = p_member and status in ('open', 'claimed', 'disputed') returning * into d;
  if not found then raise exception 'Nothing open to mark'; end if;
  return to_jsonb(d);
end $$;

create or replace function public.ss__debt_dispute(p_member uuid, p_debt uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d public.ss_debts;
begin
  update public.ss_debts set status = 'disputed', last_asked = null
  where id = p_debt and to_member = p_member and status in ('claimed', 'paid') returning * into d;
  if not found then raise exception 'Nothing to dispute'; end if;
  perform public.ss_queue(d.from_member, 'pay_ask',
    public.ss_member_name(p_member) || ' says your $' || trim(to_char(d.amount, 'FM999990.00')) || ' for Shed '
    || to_char(d.night_date, 'FMMM/FMDD') || ' hasn''t arrived. Can you check? Reply PAID once it''s sent.');
  return to_jsonb(d);
end $$;

-- ── Player functions (personal link) ──────────────────────────────────────────

create or replace function public.ss_me(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin
  return jsonb_build_object(
    'me', jsonb_build_object('id', m.id, 'name', m.name, 'sms_status', m.sms_status, 'is_admin', m.is_admin, 'pay_note', m.pay_note,
                             'has_venmo', exists (select 1 from public.players p where p.id = m.player_id and coalesce(p.venmo, '') <> ''),
                             'has_phone', public.ss_member_phone(m.id) is not null),
    'games', coalesce((select jsonb_agg(public.ss_game_json(g.id, m.id) order by g.starts_at)
                       from public.ss_games g
                       where g.status in ('open', 'on') and g.starts_at > now() - interval '6 hours'
                         and exists (select 1 from public.ss_invites i where i.game_id = g.id and i.member_id = m.id)), '[]'),
    'venues', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'address', v.address) order by v.sort, v.name)
                        from public.ss_venues v where public.ss__can_use_venue(m.id, v.id)), '[]'),
    'circle', coalesce((select jsonb_agg(member_id) from public.ss_circles where owner_id = m.id), '[]'),
    'members', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name,
                           'full', coalesce(nullif(trim(p.first_name || ' ' || p.last_name), ''), x.name)) order by x.name)
                         from public.ss_members x left join public.players p on p.id = x.player_id
                         where x.active and x.id <> m.id), '[]'),
    'debts', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'night', d.night_date, 'amount', d.amount, 'status', d.status,
                          'code', d.code, 'direction', case when d.from_member = m.id then 'owe' else 'owed' end,
                          'other', public.ss_member_name(case when d.from_member = m.id then d.to_member else d.from_member end),
                          'venmo', case when d.from_member = m.id then (select venmo from public.players where id = d.to_player) end,
                          'pay_note', case when d.from_member = m.id then (select pay_note from public.ss_members where id = d.to_member) end)
                          order by d.night_date desc)
                       from public.ss_debts d where (d.from_member = m.id or d.to_member = m.id)
                         and (d.status in ('open', 'claimed', 'disputed') or d.created_at > now() - interval '14 days')), '[]')
  );
end $$;

create or replace function public.ss_respond(p_token text, p_game uuid, p_response text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin
  if not exists (select 1 from public.ss_invites where game_id = p_game and member_id = m.id) then
    raise exception 'You weren''t invited to that game';
  end if;
  return public.ss__respond(m.id, p_game, p_response);
end $$;

create or replace function public.ss_start_game(p_token text, p_starts_at timestamptz, p_venue uuid,
  p_note text default '', p_invite uuid[] default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin
  return public.ss__start_game(m.id, p_starts_at, p_venue, p_note, p_invite, 7);
end $$;

create or replace function public.ss_widen(p_token text, p_game uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token); n int;
begin
  if not exists (select 1 from public.ss_games where id = p_game and started_by = m.id) and not m.is_admin then
    raise exception 'Only the person who started the game can ask more people';
  end if;
  n := public.ss__widen(p_game);
  return jsonb_build_object('invited', n, 'game', public.ss_game_json(p_game, m.id));
end $$;

create or replace function public.ss_invite_more(p_token text, p_game uuid, p_members uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token); g public.ss_games; n int;
begin
  select * into g from public.ss_games where id = p_game;
  if g.started_by is distinct from m.id and not m.is_admin then raise exception 'Only the starter can invite people'; end if;
  n := public.ss__invite(p_game, p_members, g.wave);
  return jsonb_build_object('invited', n, 'game', public.ss_game_json(p_game, m.id));
end $$;

create or replace function public.ss_cancel_game(p_token text, p_game uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin
  if not exists (select 1 from public.ss_games where id = p_game and started_by = m.id) and not m.is_admin then
    raise exception 'Only the person who started the game can cancel it';
  end if;
  perform public.ss__cancel(p_game, m.id);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.ss_set_circle(p_token text, p_members uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin
  delete from public.ss_circles where owner_id = m.id;
  insert into public.ss_circles(owner_id, member_id, source)
  select m.id, x, 'manual' from unnest(p_members) x where x <> m.id and exists (select 1 from public.ss_members where id = x)
  on conflict do nothing;
  return jsonb_build_object('circle', (select coalesce(jsonb_agg(member_id), '[]') from public.ss_circles where owner_id = m.id));
end $$;

-- Opt in / out of texts from the personal page. Opt-in is recorded in sms_optins
-- as carrier consent evidence, the same table lxnadvisory.com/shed/join writes.
create or replace function public.ss_set_texting(p_token text, p_on boolean, p_consent text default '', p_url text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token); ph text := public.ss_member_phone(m.id);
begin
  if p_on then
    if ph is null then raise exception 'Ask Jake to add your mobile number first'; end if;
    update public.ss_members set sms_status = 'opted_in', opted_in_at = now() where id = m.id;
    insert into public.sms_optins(program, name, phone, consent_text, source_url, status)
    values ('shed', m.name, ph, coalesce(p_consent, ''), coalesce(p_url, ''), 'active');
  else
    update public.ss_members set sms_status = 'opted_out' where id = m.id;
  end if;
  return jsonb_build_object('sms_status', case when p_on then 'opted_in' else 'opted_out' end);
end $$;

create or replace function public.ss_debt_paid(p_token text, p_debt uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin return public.ss__debt_claim(m.id, p_debt); end $$;

create or replace function public.ss_debt_dispute(p_token text, p_debt uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin return public.ss__debt_dispute(m.id, p_debt); end $$;

-- ── Organizer functions (signed in with the Shed PIN) ─────────────────────────

create or replace function public.ss__require_admin() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_shed_member() then raise exception 'Sign in with the Shed PIN first' using errcode = '42501'; end if;
end $$;

create or replace function public.ss_admin_state() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  return jsonb_build_object(
    'settings', (select jsonb_object_agg(key, value) from public.ss_settings where key <> 'server_secret'),
    'members', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'player_id', m.player_id, 'name', m.name, 'sms_status', m.sms_status, 'is_admin', m.is_admin,
        'active', m.active, 'token', m.token, 'phone', public.ss_member_phone(m.id), 'own_phone', m.phone, 'pay_note', m.pay_note,
        'venmo', p.venmo,
        'full', coalesce(nullif(trim(p.first_name || ' ' || p.last_name), ''), m.name),
        'circle', (select coalesce(jsonb_agg(member_id), '[]') from public.ss_circles where owner_id = m.id)) order by m.name)
      from public.ss_members m left join public.players p on p.id = m.player_id), '[]'),
    'venues', coalesce((select jsonb_agg(to_jsonb(v) order by v.sort, v.name) from public.ss_venues v), '[]'),
    'games', coalesce((select jsonb_agg(public.ss_game_json(g.id, null) order by g.starts_at desc)
                       from (select id, starts_at from public.ss_games order by starts_at desc limit 40) g), '[]'),
    'outbox', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'to', public.ss_member_name(o.member_id), 'kind', o.kind,
                          'body', o.body, 'status', o.status, 'skip_reason', o.skip_reason, 'created_at', o.created_at,
                          'not_before', o.not_before, 'error', o.error) order by o.id desc)
                        from (select * from public.ss_outbox order by id desc limit 150) o), '[]'),
    'inbox', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'from', coalesce(public.ss_member_name(i.member_id), i.from_phone),
                          'body', i.body, 'intent', i.intent, 'reply', i.reply, 'preview', i.preview, 'at', i.received_at) order by i.id desc)
                       from (select * from public.ss_inbox order by id desc limit 100) i), '[]'),
    'debts', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'night', d.night_date, 'amount', d.amount, 'status', d.status,
                          'code', d.code, 'from', public.ss_member_name(d.from_member), 'to', public.ss_member_name(d.to_member),
                          'asked', d.asked_count) order by d.night_date desc, d.amount desc)
                       from public.ss_debts d where d.created_at > now() - interval '90 days'), '[]')
  );
end $$;

-- ss__sync_members / ss_admin_sync_members: see the end of this file.

create or replace function public.ss_admin_member_update(p_member uuid, p_patch jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  update public.ss_members set
    name       = coalesce(nullif(trim(p_patch->>'name'), ''), name),
    phone      = case when p_patch ? 'phone' then nullif(public.ss_norm_phone(p_patch->>'phone'), '') else phone end,
    sms_status = coalesce(p_patch->>'sms_status', sms_status),
    opted_in_at = case when p_patch->>'sms_status' = 'opted_in' then now() else opted_in_at end,
    is_admin   = coalesce((p_patch->>'is_admin')::boolean, is_admin),
    active     = coalesce((p_patch->>'active')::boolean, active),
    pay_note   = case when p_patch ? 'pay_note' then left(trim(p_patch->>'pay_note'), 60) else pay_note end
  where id = p_member;
  if p_patch ? 'circle' then
    delete from public.ss_circles where owner_id = p_member;
    insert into public.ss_circles(owner_id, member_id, source)
    select p_member, (x #>> '{}')::uuid, 'manual' from jsonb_array_elements(p_patch->'circle') x
    where (x #>> '{}')::uuid <> p_member on conflict do nothing;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.ss_admin_add_member(p_name text, p_phone text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare mid uuid;
begin
  perform public.ss__require_admin();
  insert into public.ss_members(name, phone) values (trim(p_name), public.ss_norm_phone(p_phone)) returning id into mid;
  return jsonb_build_object('id', mid);
end $$;

create or replace function public.ss_admin_venue_save(p_venue jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare vid uuid := nullif(p_venue->>'id', '')::uuid;
begin
  perform public.ss__require_admin();
  if vid is null then
    insert into public.ss_venues(name, address, owner_member_id, sort)
    values (p_venue->>'name', coalesce(p_venue->>'address', ''), nullif(p_venue->>'owner_member_id', '')::uuid, coalesce((p_venue->>'sort')::int, 0))
    returning id into vid;
  else
    update public.ss_venues set name = coalesce(p_venue->>'name', name), address = coalesce(p_venue->>'address', address),
      owner_member_id = case when p_venue ? 'owner_member_id' then nullif(p_venue->>'owner_member_id', '')::uuid else owner_member_id end
    where id = vid;
  end if;
  return jsonb_build_object('id', vid);
end $$;

create or replace function public.ss_admin_start_game(p_member uuid, p_starts_at timestamptz, p_venue uuid,
  p_note text default '', p_invite uuid[] default null, p_max int default 7) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  if p_venue is not null and not exists (select 1 from public.ss_venues where id = p_venue) then raise exception 'Unknown place'; end if;
  return public.ss__start_game(p_member, p_starts_at, p_venue, p_note, p_invite, p_max);
end $$;

create or replace function public.ss_admin_respond(p_game uuid, p_member uuid, p_response text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  if p_response = 'remove' then
    delete from public.ss_invites where game_id = p_game and member_id = p_member;
    perform public.ss__fill(p_game);
    return public.ss_game_json(p_game, null);
  end if;
  return public.ss__respond(p_member, p_game, p_response);
end $$;

create or replace function public.ss_admin_invite(p_game uuid, p_members uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g public.ss_games;
begin
  perform public.ss__require_admin();
  select * into g from public.ss_games where id = p_game;
  perform public.ss__invite(p_game, p_members, g.wave);
  return public.ss_game_json(p_game, null);
end $$;

create or replace function public.ss_admin_widen(p_game uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  return jsonb_build_object('invited', public.ss__widen(p_game));
end $$;

create or replace function public.ss_admin_cancel(p_game uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  perform public.ss__cancel(p_game, null);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.ss_admin_set_setting(p_key text, p_value jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  if p_key not in ('texting_mode', 'site_url', 'quiet_start', 'quiet_end', 'settle_from', 'assistant_name') then raise exception 'Not a setting'; end if;
  if p_key = 'texting_mode' and p_value #>> '{}' not in ('off', 'test', 'live') then raise exception 'Bad mode'; end if;
  insert into public.ss_settings(key, value) values (p_key, p_value) on conflict (key) do update set value = excluded.value;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.ss_admin_debt_set(p_debt uuid, p_status text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  update public.ss_debts set status = p_status where id = p_debt;
  return jsonb_build_object('ok', true);
end $$;

-- ── Server functions (/api/*, shared secret) ──────────────────────────────────

create or replace function public.ss_srv_claim_outbox(p_secret text, p_limit int default 20) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare mode text := public.ss_setting('texting_mode') #>> '{}'; rows jsonb;
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  if mode <> 'live' then
    update public.ss_outbox set status = 'test' where status = 'queued' and not_before <= now();
    return jsonb_build_object('mode', mode, 'messages', '[]'::jsonb);
  end if;
  with picked as (
    select id from public.ss_outbox where status = 'queued' and not_before <= now() order by id limit p_limit for update skip locked
  ), upd as (
    update public.ss_outbox o set status = 'sending' from picked where o.id = picked.id returning o.id, o.to_phone, o.body
  ) select coalesce(jsonb_agg(to_jsonb(upd)), '[]') into rows from upd;
  return jsonb_build_object('mode', mode, 'messages', rows);
end $$;

create or replace function public.ss_srv_outbox_done(p_secret text, p_id bigint, p_ok boolean, p_sid text default null, p_error text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  update public.ss_outbox set status = case when p_ok then 'sent' else 'failed' end, sent_at = now(), twilio_sid = p_sid, error = p_error
  where id = p_id;
end $$;

-- What the assistant knows about the person texting: their games, debts and circle.
create or replace function public.ss_srv_context(p_secret text, p_member uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare m public.ss_members;
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  select * into m from public.ss_members where id = p_member;
  return public.ss_me(m.token) || jsonb_build_object('player_id', m.player_id, 'link', public.ss_link(m.id),
    'now_local', to_char(now() at time zone 'America/Chicago', 'Dy YYYY-MM-DD HH24:MI'));
end $$;

-- A text came in. p_intent is the simple parse done in /api/sms (lib/sms-rules.js).
-- Returns the reply to send, or handled=false so the assistant takes it.
create or replace function public.ss_srv_inbound(p_secret text, p_phone text, p_body text, p_intent text, p_preview boolean default false,
  p_member uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  ph text := public.ss_norm_phone(p_phone);
  mid uuid := p_member;
  gid uuid;
  did uuid;
  v_reply text;
  handled boolean := true;
  inbox_id bigint;
  res jsonb;
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  if mid is null then
    select m.id into mid from public.ss_members m where public.ss_member_phone(m.id) = ph and m.active
    order by (m.sms_status = 'opted_in') desc limit 1;
  end if;
  insert into public.ss_inbox(from_phone, member_id, body, intent, preview) values (coalesce(ph, p_phone), mid, p_body, p_intent, p_preview)
  returning id into inbox_id;

  if p_intent in ('stop') then
    if mid is not null and not p_preview then update public.ss_members set sms_status = 'opted_out' where id = mid; end if;
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', true, 'reply', null);
  elsif p_intent in ('start') then
    if mid is not null and not p_preview then update public.ss_members set sms_status = 'opted_in', opted_in_at = now() where id = mid; end if;
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', true, 'reply', null);
  elsif p_intent = 'help' then
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', true, 'reply', null);
  end if;

  if mid is null then
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', null, 'handled', true,
      'reply', 'This is the Shed sheepshead number. We don''t have your number yet. Sign up at lxnadvisory.com/shed/join');
  end if;

  begin
    if p_intent in ('yes', 'no', 'maybe') then
      -- the soonest open game this person was asked to, that they haven't said no to
      select i.game_id into gid from public.ss_invites i join public.ss_games g on g.id = i.game_id
      where i.member_id = mid and g.status in ('open', 'on') and g.starts_at > now() - interval '2 hours'
        and (i.response <> 'no' or p_intent <> 'no')
      order by (i.response in ('invited', 'maybe')) desc, g.starts_at limit 1;
      if gid is null then
        handled := false;
      elsif (select count(*) from public.ss_invites i join public.ss_games g on g.id = i.game_id
             where i.member_id = mid and g.status in ('open', 'on') and g.starts_at > now() and i.response in ('invited', 'maybe')) > 1 then
        handled := false;   -- more than one open invite: let the assistant ask which game
      elsif not p_preview then
        res := public.ss__respond(mid, gid, p_intent);
        v_reply := case res->>'response'
          when 'yes' then 'You''re in for ' || public.ss_game_title(gid) || '. In: ' || public.ss_names(gid, 'yes') || '.'
          when 'waitlist' then null   -- the waitlist text is already queued
          when 'maybe' then 'Got it, maybe for ' || public.ss_game_title(gid) || '. Reply Y when you know.'
          else 'Got it, you''re out for ' || public.ss_game_title(gid) || '.' end;
      else
        v_reply := '(preview) would mark ' || p_intent || ' for ' || public.ss_game_title(gid);
      end if;
    elsif p_intent = 'more' then
      select id into gid from public.ss_games where started_by = mid and status in ('open', 'on') and starts_at > now()
      order by starts_at limit 1;
      if gid is null then v_reply := 'You don''t have an open game to widen.';
      elsif p_preview then v_reply := '(preview) would ask more people for ' || public.ss_game_title(gid);
      else v_reply := 'Asked ' || public.ss__widen(gid) || ' more people for ' || public.ss_game_title(gid) || '.'; end if;
    elsif p_intent = 'cancel' then
      select id into gid from public.ss_games where started_by = mid and status in ('open', 'on') and starts_at > now()
      order by starts_at limit 1;
      if gid is null then handled := false;
      elsif p_preview then v_reply := '(preview) would cancel ' || public.ss_game_title(gid);
      else perform public.ss__cancel(gid, mid); v_reply := 'Cancelled ' || public.ss_game_title(gid) || ' and told everyone.'; end if;
    elsif p_intent = 'paid' then
      select id into did from public.ss_debts where from_member = mid and status in ('open', 'disputed') order by night_date, created_at limit 1;
      if did is null then v_reply := 'You''re all square. Nothing open.';
      elsif p_preview then v_reply := '(preview) would mark a debt paid';
      else perform public.ss__debt_claim(mid, did);
        v_reply := 'Thanks, marked paid.' || case when exists (select 1 from public.ss_debts where from_member = mid and status in ('open', 'disputed'))
                 then ' You still have another one open: reply PAID again once that''s sent too.' else '' end; end if;
    elsif p_intent = 'notpaid' then
      select id into did from public.ss_debts where to_member = mid and status in ('claimed', 'paid') order by claimed_at desc nulls last limit 1;
      if did is null then handled := false;
      elsif p_preview then v_reply := '(preview) would reopen a debt';
      else perform public.ss__debt_dispute(mid, did); v_reply := 'OK, I asked them to check.'; end if;
    else
      handled := false;
    end if;
  exception when others then
    v_reply := SQLERRM;
  end;

  if handled then update public.ss_inbox set reply = v_reply where id = inbox_id; end if;
  return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', handled, 'reply', v_reply);
end $$;

create or replace function public.ss_srv_log_reply(p_secret text, p_inbox bigint, p_reply text, p_actions jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  update public.ss_inbox set reply = p_reply, actions = p_actions where id = p_inbox;
end $$;

-- Assistant tool calls, always on behalf of the person who texted.
create or replace function public.ss_srv_act(p_secret text, p_member uuid, p_action text, p_args jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members; vid uuid;
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  select * into m from public.ss_members where id = p_member and active;
  if not found then raise exception 'Unknown member'; end if;
  if p_action = 'respond' then
    return public.ss_respond(m.token, (p_args->>'game_id')::uuid, p_args->>'response');
  elsif p_action = 'start_game' then
    select id into vid from public.ss_venues where name ilike '%' || (p_args->>'venue') || '%' order by sort limit 1;
    if vid is null then raise exception 'Unknown place. Options: %', (select string_agg(name, ', ') from public.ss_venues); end if;
    return public.ss__start_game(m.id, (p_args->>'starts_at')::timestamptz, vid, coalesce(p_args->>'note', ''), null, 7);
  elsif p_action = 'widen' then
    return public.ss_widen(m.token, (p_args->>'game_id')::uuid);
  elsif p_action = 'cancel' then
    return public.ss_cancel_game(m.token, (p_args->>'game_id')::uuid);
  elsif p_action = 'set_name' then
    update public.ss_members set name = left(trim(p_args->>'name'), 30) where id = m.id;
    return jsonb_build_object('name', left(trim(p_args->>'name'), 30));
  elsif p_action = 'debt_paid' then
    return public.ss__debt_claim(m.id, (p_args->>'debt_id')::uuid);
  elsif p_action = 'debt_received' then
    return public.ss__debt_received(m.id, (p_args->>'debt_id')::uuid);
  elsif p_action = 'tell_organizer' then
    perform public.ss_text_admins('From ' || m.name || ': ' || left(p_args->>'message', 300));
    return jsonb_build_object('ok', true);
  end if;
  raise exception 'Unknown action %', p_action;
end $$;

-- ── Settle-up after a night (reads sessions/hands, never writes them) ─────────

-- ss__settle_night: see the end of this file.

-- ── Every 10 minutes ──────────────────────────────────────────────────────────

create or replace function public.ss_tick() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  night date;
  settled int := 0;
  local_now timestamp := now() at time zone 'America/Chicago';
  mode text := public.ss_setting('texting_mode') #>> '{}';
begin
  -- games that are over
  update public.ss_games set status = 'done' where status in ('open', 'on') and starts_at < now() - interval '8 hours';

  -- day-of reminder, 3 hours ahead
  for r in select id from public.ss_games where status = 'on' and reminded_at is null
           and starts_at between now() and now() + interval '3 hours' loop
    update public.ss_games set reminded_at = now() where id = r.id;
    perform public.ss_queue(i.member_id, 'reminder', 'Reminder: Sheepshead ' || public.ss_game_title(r.id)
      || coalesce(nullif(' (' || (select v.address from public.ss_games g join public.ss_venues v on v.id = g.venue_id where g.id = r.id) || ')', ' ()'), '')
      || '. In: ' || public.ss_names(r.id, 'yes') || '.', r.id)
    from public.ss_invites i where i.game_id = r.id and i.response = 'yes';
  end loop;

  -- still short: one nudge to the starter, a day after starting or a day before the game
  for r in select g.id, g.started_by from public.ss_games g where g.status = 'open' and g.short_alert_at is null
           and g.starts_at > now() and (g.created_at < now() - interval '24 hours' or g.starts_at < now() + interval '26 hours')
           and g.created_at < now() - interval '2 hours' loop
    update public.ss_games set short_alert_at = now() where id = r.id;
    perform public.ss_queue(r.started_by, 'short', public.ss_count(r.id, 'yes') || ' in for ' || public.ss_game_title(r.id)
      || '. Need 5. Reply MORE to ask more people, or CANCEL.', r.id);
  end loop;

  -- settle nights: every table of the night ended, last hand 45+ min ago, on/after settle_from
  for night in
    select n from (
      select (s.date::timestamptz at time zone 'America/Chicago')::date n,
             bool_and(s.status = 'ended') all_ended,
             max(h.created_at) last_hand
      from public.sessions s left join public.hands h on h.session_id = s.id group by 1) x
    where all_ended and last_hand < now() - interval '45 minutes'
      and n >= (public.ss_setting('settle_from') #>> '{}')::date
      and not exists (select 1 from public.ss_nights where night_date = x.n)
  loop
    settled := settled + public.ss__settle_night(night);
  end loop;

  -- payment check-ins at noon the next day, again 3 days later, then stop
  if extract(hour from local_now) between 12 and 19 then
    for r in select d.* from public.ss_debts d where d.status in ('open') and d.from_member is not null
             and ((d.asked_count = 0 and d.night_date < local_now::date)
               or (d.asked_count = 1 and d.last_asked < now() - interval '3 days')) loop
      update public.ss_debts set asked_count = asked_count + 1, last_asked = now() where id = r.id;
      perform public.ss_queue(r.from_member, 'pay_ask', 'Did you pay ' || public.ss_member_name(r.to_member) || ' $'
        || trim(to_char(r.amount, 'FM999990.00')) || ' for Shed ' || to_char(r.night_date, 'FMMM/FMDD')
        || '? Reply PAID once it''s sent. ' || public.ss_link(r.from_member));
    end loop;
  end if;

  -- people who signed up on lxnadvisory.com/shed/join
  update public.ss_members m set sms_status = 'opted_in', opted_in_at = o.consented_at
  from public.sms_optins o
  where m.sms_status = 'none' and (o.program ilike '%shed%' or o.program ilike '%sheep%')
    and public.ss_norm_phone(o.phone) = public.ss_member_phone(m.id) and coalesce(o.status, 'active') <> 'revoked';

  -- not live: queued texts become 'test' rows nobody receives
  if mode <> 'live' then
    update public.ss_outbox set status = 'test' where status = 'queued' and not_before <= now();
  end if;
  return jsonb_build_object('settled_debts', settled, 'mode', mode);
end $$;

-- ── Seed venues ───────────────────────────────────────────────────────────────
insert into public.ss_venues(name, sort) values ('The Shed', 0) on conflict (name) do nothing;
insert into public.ss_venues(name, sort) values ('Cody''s', 1) on conflict (name) do nothing;
insert into public.ss_venues(name, sort) values ('Matt Schaefer''s', 2) on conflict (name) do nothing;

-- ── Grants ────────────────────────────────────────────────────────────────────
do $$
declare f record;
begin
  for f in select p.oid::regprocedure sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'ss\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.proname in ('ss_me', 'ss_respond', 'ss_start_game', 'ss_widen', 'ss_invite_more', 'ss_cancel_game', 'ss_set_circle',
                     'ss_set_texting', 'ss_debt_paid', 'ss_debt_dispute')
       or f.proname like 'ss\_srv\_%' then
      execute format('grant execute on function %s to anon, authenticated', f.sig);
    elsif f.proname like 'ss\_admin\_%' then
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
  end loop;
end $$;

-- ── Added while applying (Dec 4) ──────────────────────────────────────────────

create or replace function public.ss__settle_night(p_night date) returns int
language plpgsql security definer set search_path = '' as $$
declare
  sids uuid[]; pids uuid[]; bals numeric[];
  ci int; di int; n int := 0; amt numeric;
  md text := to_char(p_night, 'FMMM/FMDD');
  pay_lines text; r record;
begin
  select array_agg(id) into sids from public.sessions
  where (date::timestamptz at time zone 'America/Chicago')::date = p_night;
  if sids is null then return 0; end if;
  insert into public.ss_nights(night_date, session_ids) values (p_night, sids) on conflict do nothing;
  if not found then return 0; end if;
  select array_agg(pid::uuid order by pid), array_agg(bal order by pid) into pids, bals
  from (select pid, round(sum(delta)::numeric, 2) as bal
        from (select s.seat_order[i] as pid, h.seat_deltas[i] as delta
              from public.sessions s join public.hands h on h.session_id = s.id,
                   generate_subscripts(h.seat_deltas, 1) i
              where s.id = any(sids) and i <= cardinality(s.seat_order)) x
        where pid ~ '^[0-9a-f-]{36}$'
        group by pid having abs(sum(delta)) > 0.004) t;
  if pids is null then return 0; end if;
  -- greedy: biggest debtor pays biggest creditor (same as settleDebts in the app)
  loop
    ci := null; di := null;
    select k into ci from generate_subscripts(bals, 1) k where bals[k] > 0.004 order by bals[k] desc limit 1;
    select k into di from generate_subscripts(bals, 1) k where bals[k] < -0.004 order by bals[k] asc limit 1;
    exit when ci is null or di is null or n > 60;
    amt := least(bals[ci], -bals[di]);
    insert into public.ss_debts(night_date, from_player, to_player, from_member, to_member, amount, code)
    values (p_night, pids[di], pids[ci],
            (select id from public.ss_members where player_id = pids[di]), (select id from public.ss_members where player_id = pids[ci]),
            amt, upper(substr(md5(random()::text), 1, 4)));
    bals[ci] := bals[ci] - amt; bals[di] := bals[di] + amt; n := n + 1;
  end loop;
  -- one text per payer with a Venmo link for each person they owe
  for r in select from_member, sum(amount) total from public.ss_debts where night_date = p_night and from_member is not null group by from_member loop
    select string_agg(public.ss_member_name(d.to_member) || ' $' || trim(to_char(d.amount, 'FM999990.00')) || ': '
             || coalesce('https://venmo.com/?txn=pay&recipients=' || nullif(regexp_replace(p.venmo, '^@', ''), '')
                         || '&amount=' || trim(to_char(d.amount, 'FM999990.00')) || '&note=Shed%20' || replace(md, '/', '%2F') || '%20' || d.code,
                         nullif(m2.pay_note, ''), 'cash at the next game'), E'\n')
      into pay_lines
    from public.ss_debts d left join public.players p on p.id = d.to_player
    left join public.ss_members m2 on m2.id = d.to_member
    where d.night_date = p_night and d.from_member = r.from_member;
    perform public.ss_queue(r.from_member, 'pay', 'Shed ' || md || ': you''re down $' || trim(to_char(r.total, 'FM999990.00'))
      || '. Pay:' || E'\n' || pay_lines || E'\nReply PAID once sent.');
  end loop;
  return n;
end $$;

-- One member per scoring-app player, auto circles, Jake as organizer. Safe to re-run.
create or replace function public.ss__sync_members() returns int
language plpgsql security definer set search_path = '' as $$
declare r record; added int := 0;
begin
  insert into public.ss_members(player_id, name)
  select p.id, coalesce(nullif(trim(p.first_name), ''), 'Player') from public.players p
  where not exists (select 1 from public.ss_members m where m.player_id = p.id);
  get diagnostics added = row_count;
  update public.ss_members set is_admin = true
  where player_id = (select id from public.players where first_name = 'Jake' and last_name = 'Aleckson' limit 1);
  for r in select id from public.ss_members m where not exists (select 1 from public.ss_circles c where c.owner_id = m.id) loop
    perform public.ss__auto_circle(r.id);
  end loop;
  update public.ss_members m set sms_status = 'opted_in', opted_in_at = o.consented_at
  from public.sms_optins o
  where m.sms_status = 'none' and (o.program ilike '%shed%' or o.program ilike '%sheep%')
    and public.ss_norm_phone(o.phone) = public.ss_member_phone(m.id) and coalesce(o.status, 'active') <> 'revoked';
  return added;
end $$;

create or replace function public.ss_admin_sync_members() returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  return jsonb_build_object('added', public.ss__sync_members());
end $$;

create or replace function public.ss_srv_member_by_phone(p_secret text, p_phone text) returns uuid
language sql stable security definer set search_path = '' as $$
  select m.id from public.ss_members m
  where public.ss_secret_ok(p_secret) and public.ss_member_phone(m.id) = public.ss_norm_phone(p_phone) and m.active
  order by (m.sms_status = 'opted_in') desc limit 1
$$;

create or replace function public.ss_srv_admin_member(p_secret text) returns uuid
language sql stable security definer set search_path = '' as $$
  select id from public.ss_members where public.ss_secret_ok(p_secret) and is_admin and active order by created_at limit 1
$$;

-- Live mode only: poke /api/sms?send=1 to send what's queued.
create or replace function public.ss_kick_sender() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.ss_setting('texting_mode') #>> '{}' = 'live'
     and exists (select 1 from public.ss_outbox where status = 'queued' and not_before <= now()) then
    perform net.http_post(
      url := (public.ss_setting('site_url') #>> '{}') || '/api/sms?send=1',
      headers := jsonb_build_object('content-type', 'application/json', 'x-ss-secret', public.ss_setting('server_secret') #>> '{}'),
      body := '{}'::jsonb, timeout_milliseconds := 30000);
  end if;
end $$;

-- (grants block above re-run after these; ss_kick_sender / ss__* stay ungranted)

select public.ss__sync_members();
-- Matt Smith and Matt Schaefer both start with "Matt"
update public.ss_members m set name = p.first_name || ' ' || left(p.last_name, 1)
from public.players p where p.id = m.player_id and p.last_name <> ''
  and (select count(*) from public.players q where q.first_name = p.first_name) > 1;
update public.ss_members m set name = 'Smith' from public.players p where p.id = m.player_id and p.first_name = 'Matt' and p.last_name = 'Smith';
update public.ss_venues set owner_member_id = (select m.id from public.ss_members m join public.players p on p.id = m.player_id
  where p.first_name = 'Cody' and p.last_name = 'Whitlock') where name = 'Cody''s';
update public.ss_venues set owner_member_id = (select m.id from public.ss_members m join public.players p on p.id = m.player_id
  where p.first_name = 'Matt' and p.last_name = 'Schaefer') where name = 'Matt Schaefer''s';
select cron.schedule('shed-tick', '*/10 * * * *', $c$ select public.ss_tick(); select public.ss_kick_sender(); $c$);

-- texting mode for the Vercel function (so it never replies while in test mode)
create or replace function public.ss_srv_mode(p_secret text) returns text
language sql stable security definer set search_path = '' as $$
  select case when public.ss_secret_ok(p_secret) then public.ss_setting('texting_mode') #>> '{}' end
$$;
revoke execute on function public.ss_srv_mode(text) from public;
grant execute on function public.ss_srv_mode(text) to anon, authenticated;

-- backup for players without Venmo (Dec 5): payee marks a debt received; players set how they take money
create or replace function public.ss_debt_received(p_token text, p_debt uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  return public.ss__debt_received((public.ss_member_by_token(p_token)).id, p_debt);
end $$;

create or replace function public.ss_set_pay_note(p_token text, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members := public.ss_member_by_token(p_token);
begin
  update public.ss_members set pay_note = left(trim(coalesce(p_note, '')), 60) where id = m.id;
  return jsonb_build_object('pay_note', left(trim(coalesce(p_note, '')), 60));
end $$;

revoke execute on function public.ss__debt_received(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.ss_debt_received(text, uuid) from public;
revoke execute on function public.ss_set_pay_note(text, text) from public;
grant execute on function public.ss_debt_received(text, uuid) to anon, authenticated;
grant execute on function public.ss_set_pay_note(text, text) to anon, authenticated;
