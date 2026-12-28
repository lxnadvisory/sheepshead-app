-- Jan 7 pilot fixes (Dec 28)
--  1. Intro texts: an editable intro (setting intro_text) plus the person's own link,
--     sent once to each person when they're opted in (automatically, or chosen by an organizer).
--  2. "Did you pay?" answered with Y / YES counts as PAID (N gets a gentle reply), instead of
--     being read as a game reply.
--  3. ss_tick no longer fails when a debt's payee has no member row (names fall back to the
--     player's first name), new players get member rows, and payment check-ins only cover
--     nights on/after settle_from (now 2027-01-07, so the Dec 10 debts are never texted).
--  4. After a night: winners get what they won and who pays them; everyone who played gets
--     the night recap / stats link.
--  5. Calendar: /cal/<code> serves an .ics for a game; the "you're in" and "game on" texts link it.
--  6. The invite text includes the game's note, so the starter can add a line.
--  7. Who can be texted (Jake, Dec 28): everyone who entered their own number in the app, unless
--     they opted out. Intros go only to the people an organizer picks (auto_intro off).
--  8. CANCEL alone is a carrier opt-out word, so starters now reply CALL OFF to cancel a game.
--  9. Starting a game by text can name exactly who to invite.

alter table public.ss_members add column if not exists intro_sent_at timestamptz;

insert into public.ss_settings(key, value) values
  ('intro_text', to_jsonb($t$Hey {name}, I'm The Mench. I run the invites for Sheepshead at the Shed. Save this number!

GAMES: When a game is set, I'll text you. Reply Y if you're in, N if you're out, M for maybe.

WANT TO PLAY? Text me a day, a time and who you want, and I'll ask them.

QUESTIONS: Ask "who's in?" or "who's won the most this year?" anytime.

AFTER THE GAME: I'll text what you won or owe, with Venmo links.

Reply STOP to opt out.$t$::text)),
  ('auto_intro', 'false'::jsonb)
on conflict (key) do nothing;
update public.ss_settings set value = '"2027-01-07"'::jsonb where key = 'settle_from';

-- Name for texts: member's name, else the scoring app's first name.
create or replace function public.ss__person(p_member uuid, p_player uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(public.ss_member_name(p_member),
                  (select nullif(trim(first_name), '') from public.players where id = p_player), 'someone')
$$;

create or replace function public.ss__cal_code(p_game uuid) returns text
language sql immutable as $$ select left(replace(p_game::text, '-', ''), 10) $$;

create or replace function public.ss__cal_link(p_game uuid) returns text
language sql stable security definer set search_path = '' as $$
  select (select value #>> '{}' from public.ss_settings where key = 'site_url') || '/cal/' || public.ss__cal_code(p_game)
$$;

-- Public: what an .ics needs for one game (no names, no phones).
create or replace function public.ss_cal(p_code text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', g.id, 'starts_at', g.starts_at, 'status', g.status, 'note', g.note,
                            'venue', v.name, 'address', v.address, 'title', public.ss_game_title(g.id),
                            'link', (select value #>> '{}' from public.ss_settings where key = 'site_url'))
  from public.ss_games g left join public.ss_venues v on v.id = g.venue_id
  where p_code ~ '^[0-9a-f]{10}$' and replace(g.id::text, '-', '') like p_code || '%'
  order by g.created_at desc limit 1
$$;

-- Quiet hours now also hold intros and the after-game texts.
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
  if not found or p_body is null or p_body = '' then return; end if;
  if not m.active then st := 'skipped'; why := 'inactive';
  elsif m.sms_status = 'opted_out' then st := 'skipped'; why := 'opted out';
  elsif ph is null then st := 'skipped'; why := 'no phone';
  end if;
  if p_kind in ('invite', 'widen', 'pay', 'pay_ask', 'short', 'paid_notice', 'intro', 'won', 'recap')
     and (extract(hour from local_now) >= qs or extract(hour from local_now) < qe) then
    nb := (date_trunc('day', local_now) + case when extract(hour from local_now) >= qs then interval '1 day' else interval '0' end
           + make_interval(hours => qe)) at time zone 'America/Chicago';
  end if;
  p_body := regexp_replace(translate(p_body, '‘’“”–—…', '''''""--.'), '[^\x20-\x7E\n]', '', 'g');
  insert into public.ss_outbox(member_id, to_phone, kind, body, game_id, status, skip_reason, not_before)
  values (p_member, ph, p_kind, p_body, p_game, st, why, nb);
end $$;

-- Intro: two texts, once per person. Only marked sent when texting is live.
create or replace function public.ss__send_intro(p_member uuid, p_body text default null) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  m public.ss_members;
  live boolean := (public.ss_setting('texting_mode') #>> '{}') = 'live';
begin
  select * into m from public.ss_members where id = p_member;
  if not found or not m.active or m.sms_status = 'opted_out' or public.ss_member_phone(m.id) is null then return false; end if;
  perform public.ss_queue(m.id, 'intro', replace(coalesce(nullif(trim(p_body), ''), public.ss_setting('intro_text') #>> '{}'), '{name}', m.name));
  perform public.ss_queue(m.id, 'intro', 'Your own link, with games, your circle and what you owe: ' || public.ss_link(m.id));
  if live then update public.ss_members set intro_sent_at = now() where id = m.id; end if;
  return true;
end $$;

-- Organizer: save the intro wording and send it to the people picked.
create or replace function public.ss_admin_send_intro(p_members uuid[], p_body text default null, p_resend boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record; sent int := 0; waiting text[] := '{}'; already text[] := '{}';
begin
  perform public.ss__require_admin();
  if nullif(trim(p_body), '') is not null then
    update public.ss_settings set value = to_jsonb(trim(p_body)) where key = 'intro_text';
  end if;
  for r in select * from public.ss_members where id = any(p_members) order by name loop
    if r.intro_sent_at is not null and not p_resend then already := already || r.name;
    elsif r.sms_status = 'opted_out' or public.ss_member_phone(r.id) is null then waiting := waiting || r.name;
    elsif public.ss__send_intro(r.id) then sent := sent + 1;
    end if;
  end loop;
  return jsonb_build_object('sent', sent, 'cant_text', to_jsonb(waiting), 'already_had_it', to_jsonb(already),
                            'mode', public.ss_setting('texting_mode') #>> '{}');
end $$;

create or replace function public.ss_admin_set_intro(p_body text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  if nullif(trim(p_body), '') is null then raise exception 'The intro can''t be empty'; end if;
  update public.ss_settings set value = to_jsonb(trim(p_body)) where key = 'intro_text';
end $$;

-- Invite text carries the starter's note.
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
      'Sheepshead ' || public.ss_game_title(p_game) || ', started by ' || starter || '.'
      || coalesce(' ' || nullif(trim(g.note), ''), '')
      || ' In so far: ' || coalesce(nullif(ins, ''), 'nobody yet') || '. You in? Reply Y, N or M, or tap ' || public.ss_link(r.id), p_game);
    n := n + 1;
  end loop;
  return n;
end $$;

-- "Game on" text links the calendar file.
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
    perform public.ss_queue(r.member_id, 'promoted', 'A seat opened up: you''re in for Sheepshead ' || title
      || '. Reply N if you can''t make it. Add to calendar: ' || public.ss__cal_link(p_game), p_game);
  end loop;
  if g.status = 'open' and public.ss_count(p_game, 'yes') >= g.min_seats then
    update public.ss_games set status = 'on' where id = p_game;
    for r in select member_id from public.ss_invites where game_id = p_game and response = 'yes' loop
      perform public.ss_queue(r.member_id, 'game_on',
        'Game on! Sheepshead ' || title || ': ' || public.ss_names(p_game, 'yes') || '. Add to calendar: ' || public.ss__cal_link(p_game), p_game);
    end loop;
    if g.started_by is not null and not exists (select 1 from public.ss_members where id = g.started_by and is_admin) then
      perform public.ss_text_admins('FYI game on ' || title || ': ' || public.ss_names(p_game, 'yes'), p_game);
    end if;
  end if;
end $$;

-- After a night: debts, then one text per person who played.
create or replace function public.ss__settle_night(p_night date) returns int
language plpgsql security definer set search_path = '' as $$
declare
  sids uuid[]; pids uuid[]; bals numeric[];
  ci int; di int; n int := 0; amt numeric;
  md text := to_char(p_night, 'FMMM/FMDD');
  pay_lines text; r record; tok text; recap text;
begin
  select array_agg(id order by id) into sids from public.sessions
  where (date::timestamptz at time zone 'America/Chicago')::date = p_night;
  if sids is null then return 0; end if;
  insert into public.ss_nights(night_date, session_ids) values (p_night, sids) on conflict do nothing;
  if not found then return 0; end if;

  -- the night's recap page (reuse the app's share link when it exists)
  select token into tok from public.night_shares where night_date = p_night
    and (select array_agg(x order by x) from unnest(session_ids) x) = sids limit 1;
  if tok is null then
    tok := replace(replace(rtrim(encode(extensions.gen_random_bytes(18), 'base64'), '='), '+', '-'), '/', '_');
    insert into public.night_shares(token, night_date, session_ids) values (tok, p_night, sids);
  end if;
  recap := (select value #>> '{}' from public.ss_settings where key = 'site_url') || '/night/' || tok;

  select array_agg(pid::uuid order by pid), array_agg(bal order by pid) into pids, bals
  from (select pid, round(sum(delta)::numeric, 2) as bal
        from (select s.seat_order[i] as pid, h.seat_deltas[i] as delta
              from public.sessions s join public.hands h on h.session_id = s.id,
                   generate_subscripts(h.seat_deltas, 1) i
              where s.id = any(sids) and i <= cardinality(s.seat_order)) x
        where pid ~ '^[0-9a-f-]{36}$'
        group by pid having abs(sum(delta)) > 0.004) t;

  if pids is not null then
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
  end if;

  -- people who owe: one text with a Venmo link for each person they owe
  for r in select from_member, sum(amount) total from public.ss_debts where night_date = p_night and from_member is not null group by from_member loop
    select string_agg(public.ss__person(d.to_member, d.to_player) || ' $' || trim(to_char(d.amount, 'FM999990.00')) || ': '
             || coalesce('https://venmo.com/?txn=pay&recipients=' || nullif(regexp_replace(p.venmo, '^@', ''), '')
                         || '&amount=' || trim(to_char(d.amount, 'FM999990.00')) || '&note=Shed%20' || replace(md, '/', '%2F') || '%20' || d.code,
                         nullif(m2.pay_note, ''), 'cash at the next game'), E'\n')
      into pay_lines
    from public.ss_debts d left join public.players p on p.id = d.to_player
    left join public.ss_members m2 on m2.id = d.to_member
    where d.night_date = p_night and d.from_member = r.from_member;
    perform public.ss_queue(r.from_member, 'pay', 'Shed ' || md || ': you''re down $' || trim(to_char(r.total, 'FM999990.00'))
      || '. Pay:' || E'\n' || pay_lines || E'\nReply PAID (or Y) once sent. Recap and stats: ' || recap);
  end loop;

  -- winners: what they won and who pays them
  for r in select to_member, sum(amount) total,
                  string_agg(public.ss__person(from_member, from_player) || ' $' || trim(to_char(amount, 'FM999990.00')), ', ' order by amount desc) payers
           from public.ss_debts where night_date = p_night and to_member is not null group by to_member loop
    perform public.ss_queue(r.to_member, 'won', 'Shed ' || md || ': you won $' || trim(to_char(r.total, 'FM999990.00'))
      || '. Paying you: ' || r.payers || '. They got a pay link; reply NOTPAID if one never comes. Recap and stats: ' || recap);
  end loop;

  -- everyone else who played (broke even)
  for r in select distinct m.id from public.sessions s, unnest(s.seat_order) o
           join public.ss_members m on m.player_id::text = o
           where s.id = any(sids)
             and not exists (select 1 from public.ss_debts d where d.night_date = p_night and (d.from_member = m.id or d.to_member = m.id)) loop
    perform public.ss_queue(r.id, 'recap', 'Shed ' || md || ' is in the books, and you broke even. Recap and stats: ' || recap);
  end loop;
  return n;
end $$;

create or replace function public.ss_tick() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  night date;
  settled int := 0;
  intros int := 0;
  local_now timestamp := now() at time zone 'America/Chicago';
  mode text := public.ss_setting('texting_mode') #>> '{}';
  since date := coalesce((public.ss_setting('settle_from') #>> '{}')::date, local_now::date);
begin
  -- new players in the scoring app get a member row (and their debts a payee)
  if exists (select 1 from public.players p where not exists (select 1 from public.ss_members m where m.player_id = p.id)) then
    perform public.ss__sync_members();
  end if;
  update public.ss_debts d set to_member = m.id from public.ss_members m where d.to_member is null and m.player_id = d.to_player;
  update public.ss_debts d set from_member = m.id from public.ss_members m where d.from_member is null and m.player_id = d.from_player;

  update public.ss_games set status = 'done' where status in ('open', 'on') and starts_at < now() - interval '8 hours';

  for r in select id from public.ss_games where status = 'on' and reminded_at is null
           and starts_at between now() and now() + interval '3 hours' loop
    update public.ss_games set reminded_at = now() where id = r.id;
    perform public.ss_queue(i.member_id, 'reminder', 'Reminder: Sheepshead ' || public.ss_game_title(r.id)
      || coalesce(nullif(' (' || (select v.address from public.ss_games g join public.ss_venues v on v.id = g.venue_id where g.id = r.id) || ')', ' ()'), '')
      || '. In: ' || public.ss_names(r.id, 'yes') || '.', r.id)
    from public.ss_invites i where i.game_id = r.id and i.response = 'yes';
  end loop;

  for r in select g.id, g.started_by from public.ss_games g where g.status = 'open' and g.short_alert_at is null
           and g.starts_at > now() and (g.created_at < now() - interval '24 hours' or g.starts_at < now() + interval '26 hours')
           and g.created_at < now() - interval '2 hours' loop
    update public.ss_games set short_alert_at = now() where id = r.id;
    perform public.ss_queue(r.started_by, 'short', public.ss_count(r.id, 'yes') || ' in for ' || public.ss_game_title(r.id)
      || '. Need 5. Reply MORE to ask more people, or CALL OFF.', r.id);
  end loop;

  for night in
    select n from (
      select (s.date::timestamptz at time zone 'America/Chicago')::date n,
             bool_and(s.status = 'ended') all_ended,
             max(h.created_at) last_hand
      from public.sessions s left join public.hands h on h.session_id = s.id group by 1) x
    where all_ended and last_hand < now() - interval '45 minutes'
      and n >= since
      and not exists (select 1 from public.ss_nights where night_date = x.n)
  loop
    settled := settled + public.ss__settle_night(night);
  end loop;

  -- payment check-ins at noon the next day, again 3 days later, then stop
  if extract(hour from local_now) between 12 and 19 then
    for r in select d.* from public.ss_debts d where d.status = 'open' and d.from_member is not null and d.night_date >= since
             and ((d.asked_count = 0 and d.night_date < local_now::date)
               or (d.asked_count = 1 and d.last_asked < now() - interval '3 days')) loop
      update public.ss_debts set asked_count = asked_count + 1, last_asked = now() where id = r.id;
      perform public.ss_queue(r.from_member, 'pay_ask', 'Did you pay ' || public.ss__person(r.to_member, r.to_player) || ' $'
        || trim(to_char(r.amount, 'FM999990.00')) || ' for Shed ' || to_char(r.night_date, 'FMMM/FMDD')
        || '? Reply Y once it''s sent. ' || public.ss_link(r.from_member));
    end loop;
  end if;

  -- people who signed up on lxnadvisory.com/shed/join
  update public.ss_members m set sms_status = 'opted_in', opted_in_at = o.consented_at
  from public.sms_optins o
  where m.sms_status = 'none' and (o.program ilike '%shed%' or o.program ilike '%sheep%')
    and public.ss_norm_phone(o.phone) = public.ss_member_phone(m.id) and coalesce(o.status, 'active') <> 'revoked';

  -- welcome texts for anyone newly opted in (live only, so test mode doesn't use them up)
  if mode = 'live' and coalesce((public.ss_setting('auto_intro') #>> '{}')::boolean, true) then
    for r in select id from public.ss_members where active and sms_status <> 'opted_out' and intro_sent_at is null loop
      if public.ss__send_intro(r.id) then intros := intros + 1; end if;
    end loop;
  end if;

  if mode <> 'live' then
    update public.ss_outbox set status = 'test' where status = 'queued' and not_before <= now();
  end if;
  return jsonb_build_object('settled_debts', settled, 'intros', intros, 'mode', mode);
end $$;

-- Inbound: a Y / N right after a payment text answers the payment, not a game.
create or replace function public.ss_srv_inbound(p_secret text, p_phone text, p_body text, p_intent text,
  p_preview boolean default false, p_member uuid default null) returns jsonb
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
  last_kind text;
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  if mid is null then
    select m.id into mid from public.ss_members m where public.ss_member_phone(m.id) = ph and m.active
    order by (m.sms_status = 'opted_in') desc limit 1;
  end if;
  insert into public.ss_inbox(from_phone, member_id, body, intent, preview) values (coalesce(ph, p_phone, ''), mid, p_body, p_intent, p_preview)
  returning id into inbox_id;

  if p_intent = 'stop' then
    if mid is not null and not p_preview then update public.ss_members set sms_status = 'opted_out' where id = mid; end if;
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', true, 'reply', null);
  elsif p_intent = 'start' then
    if mid is not null and not p_preview then update public.ss_members set sms_status = 'opted_in', opted_in_at = now() where id = mid; end if;
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', true, 'reply', null);
  elsif p_intent = 'help' then
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', true, 'reply', null);
  end if;

  if mid is null then
    return jsonb_build_object('inbox_id', inbox_id, 'member_id', null, 'handled', true,
      'reply', 'This is The Mench, the texting number for Sheepshead at the Shed. We don''t have your number yet. Sign up at lxnadvisory.com/shed/join');
  end if;

  -- was the last game-or-money text to this person about paying?
  if p_intent in ('yes', 'no') then
    select o.kind into last_kind from public.ss_outbox o
    where o.member_id = mid and o.created_at > now() - interval '5 days'
      and o.kind in ('pay', 'pay_ask', 'invite', 'widen', 'promoted', 'game_on', 'short', 'reminder', 'waitlist')
    order by o.id desc limit 1;
    if last_kind in ('pay', 'pay_ask')
       and exists (select 1 from public.ss_debts where from_member = mid and status in ('open', 'disputed')) then
      if p_intent = 'yes' then p_intent := 'paid';
      else
        update public.ss_inbox set reply = 'No problem. Reply Y once it''s sent.' where id = inbox_id;
        return jsonb_build_object('inbox_id', inbox_id, 'member_id', mid, 'handled', true, 'reply', 'No problem. Reply Y once it''s sent.');
      end if;
    end if;
  end if;

  begin
    if p_intent in ('yes', 'no', 'maybe') then
      select i.game_id into gid from public.ss_invites i join public.ss_games g on g.id = i.game_id
      where i.member_id = mid and g.status in ('open', 'on') and g.starts_at > now() - interval '2 hours'
        and (i.response <> 'no' or p_intent <> 'no')
      order by (i.response in ('invited', 'maybe')) desc, g.starts_at limit 1;
      if gid is null then
        handled := false;
      elsif (select count(*) from public.ss_invites i join public.ss_games g on g.id = i.game_id
             where i.member_id = mid and g.status in ('open', 'on') and g.starts_at > now() and i.response in ('invited', 'maybe')) > 1 then
        handled := false;
      elsif p_preview then
        v_reply := '(preview) would mark ' || p_intent || ' for ' || public.ss_game_title(gid);
      else
        res := public.ss__respond(mid, gid, p_intent);
        v_reply := case res->>'response'
          when 'yes' then 'You''re in for ' || public.ss_game_title(gid) || '. In: ' || public.ss_names(gid, 'yes')
                          || '. Add to calendar: ' || public.ss__cal_link(gid)
          when 'waitlist' then null
          when 'maybe' then 'Got it, maybe for ' || public.ss_game_title(gid) || '. Reply Y when you know.'
          else 'Got it, you''re out for ' || public.ss_game_title(gid) || '.' end;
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
                 then ' You have another one open too: reply Y again once that''s sent.' else '' end; end if;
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

-- Organizer view: intro status per person, debt names that never come back blank.
create or replace function public.ss_admin_state() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.ss__require_admin();
  return jsonb_build_object(
    'settings', (select jsonb_object_agg(key, value) from public.ss_settings where key <> 'server_secret'),
    'members', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'player_id', m.player_id, 'name', m.name, 'sms_status', m.sms_status, 'is_admin', m.is_admin,
        'active', m.active, 'token', m.token, 'phone', public.ss_member_phone(m.id), 'own_phone', m.phone, 'pay_note', m.pay_note,
        'venmo', p.venmo, 'intro_sent_at', m.intro_sent_at,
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
                          'code', d.code, 'from', public.ss__person(d.from_member, d.from_player), 'to', public.ss__person(d.to_member, d.to_player),
                          'asked', d.asked_count) order by d.night_date desc, d.amount desc)
                       from public.ss_debts d where d.created_at > now() - interval '90 days'), '[]')
  );
end $$;

-- Grants: internal helpers closed, organizer functions open to the header check, ss_cal public.
revoke all on function public.ss__person(uuid, uuid) from public, anon, authenticated;
revoke all on function public.ss__cal_code(uuid) from public, anon, authenticated;
revoke all on function public.ss__cal_link(uuid) from public, anon, authenticated;
revoke all on function public.ss__send_intro(uuid, text) from public, anon, authenticated;
revoke all on function public.ss_cal(text) from public;
grant execute on function public.ss_cal(text) to anon, authenticated;
revoke all on function public.ss_admin_send_intro(uuid[], text, boolean) from public;
revoke all on function public.ss_admin_set_intro(text) from public;
grant execute on function public.ss_admin_send_intro(uuid[], text, boolean) to anon, authenticated;
grant execute on function public.ss_admin_set_intro(text) to anon, authenticated;

-- Short-handed text after a drop says CALL OFF (same rules as before otherwise).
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
          || '. Reply MORE to ask more people, or CALL OFF.', p_game);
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

-- Names (from a text) to members: exact short name, full name, or a unique first-name match.
create or replace function public.ss__find_members(p_names text[]) returns uuid[]
language plpgsql stable security definer set search_path = '' as $$
declare n text; hits uuid[]; out uuid[] := '{}';
begin
  foreach n in array p_names loop
    n := trim(n);
    continue when n = '';
    select array_agg(m.id) into hits from public.ss_members m left join public.players p on p.id = m.player_id
    where m.active and (lower(m.name) = lower(n) or lower(trim(p.first_name || ' ' || p.last_name)) = lower(n));
    if hits is null then
      select array_agg(m.id) into hits from public.ss_members m left join public.players p on p.id = m.player_id
      where m.active and (m.name ilike n || '%' or trim(p.first_name || ' ' || p.last_name) ilike '%' || n || '%');
    end if;
    if hits is null then raise exception 'No one named "%" in the group', n; end if;
    if cardinality(hits) > 1 then
      raise exception 'More than one "%": %. Which one?', n,
        (select string_agg(coalesce(nullif(trim(p.first_name || ' ' || p.last_name), ''), m.name), ', ')
         from public.ss_members m left join public.players p on p.id = m.player_id where m.id = any(hits));
    end if;
    out := out || hits;
  end loop;
  return out;
end $$;

create or replace function public.ss_srv_act(p_secret text, p_member uuid, p_action text, p_args jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m public.ss_members; vid uuid; who uuid[];
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  select * into m from public.ss_members where id = p_member and active;
  if not found then raise exception 'Unknown member'; end if;
  if p_action = 'respond' then
    return public.ss_respond(m.token, (p_args->>'game_id')::uuid, p_args->>'response');
  elsif p_action = 'start_game' then
    select id into vid from public.ss_venues where name ilike '%' || (p_args->>'venue') || '%' order by sort limit 1;
    if vid is null then raise exception 'Unknown place. Options: %', (select string_agg(name, ', ') from public.ss_venues); end if;
    if jsonb_typeof(p_args->'invite') = 'array' and jsonb_array_length(p_args->'invite') > 0 then
      who := public.ss__find_members(array(select jsonb_array_elements_text(p_args->'invite')));
    end if;
    return public.ss__start_game(m.id, (p_args->>'starts_at')::timestamptz, vid, coalesce(p_args->>'note', ''), who, 7);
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

revoke all on function public.ss__find_members(text[]) from public, anon, authenticated;
