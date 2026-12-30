-- Real calendar invites from Jake's "Shed" Google Calendar (Dec 29, Jake's rule):
--   * a player who confirms (Y) is added as a guest and gets ONE invite email
--   * nobody is ever emailed on an update: no detail changes, removals are silent
--   * the guest list shows who's confirmed
-- The app asks a small Google Apps Script web app (on Jake's account) to do the calendar work.
-- api/sms.js runs the sync after each send pass (every 10 minutes and after each inbound text).
-- Nothing happens until ss_settings has calendar_url and calendar_secret.

alter table public.ss_games   add column if not exists calendar_event_id text;
alter table public.ss_invites add column if not exists cal_added_at timestamptz;

-- What the calendar still needs, per game: who to add (confirmed, has email, not yet added)
-- and who to drop quietly (added earlier, no longer a yes).
create or replace function public.ss_srv_cal_pending(p_secret text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare out jsonb;
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied'; end if;
  if coalesce(public.ss_setting('calendar_url') #>> '{}', '') = '' then return jsonb_build_object('ready', false); end if;
  select coalesce(jsonb_agg(x), '[]') into out from (
    select jsonb_build_object(
      'game_id', g.id,
      'event_id', g.calendar_event_id,
      'title', 'Sheepshead',
      'start', g.starts_at,
      'end', g.starts_at + interval '3 hours',
      'location', concat_ws(', ', v.name, nullif(v.address, '')),
      'description', 'Sheepshead at ' || coalesce(v.name, 'the Shed') || ', set up through The Mench.' || chr(10)
                     || 'Seats ' || g.max_seats || '. Can''t make it? Text N to The Mench at 608-795-5522.' || chr(10)
                     || 'The guest list is who''s confirmed so far.',
      'add', coalesce((select jsonb_agg(jsonb_build_object('member_id', m.id, 'email', lower(trim(p.email)), 'name', m.name))
                       from public.ss_invites i join public.ss_members m on m.id = i.member_id
                       join public.players p on p.id = m.player_id
                       where i.game_id = g.id and i.response = 'yes' and i.cal_added_at is null
                         and coalesce(trim(p.email), '') like '%@%'), '[]'),
      'remove', coalesce((select jsonb_agg(jsonb_build_object('member_id', m.id, 'email', lower(trim(p.email))))
                          from public.ss_invites i join public.ss_members m on m.id = i.member_id
                          join public.players p on p.id = m.player_id
                          where i.game_id = g.id and i.response <> 'yes' and i.cal_added_at is not null
                            and coalesce(trim(p.email), '') like '%@%'), '[]')
    ) x
    from public.ss_games g left join public.ss_venues v on v.id = g.venue_id
    where g.status in ('open', 'on') and g.starts_at > now()
  ) s where jsonb_array_length(x->'add') > 0 or jsonb_array_length(x->'remove') > 0;
  return jsonb_build_object('ready', true,
    'url', public.ss_setting('calendar_url') #>> '{}',
    'secret', public.ss_setting('calendar_secret') #>> '{}',
    'calendar_id', public.ss_setting('calendar_id') #>> '{}',
    'games', out);
end $$;
revoke execute on function public.ss_srv_cal_pending(text) from public;
grant execute on function public.ss_srv_cal_pending(text) to anon, authenticated;

-- Record what the script did.
create or replace function public.ss_srv_cal_done(p_secret text, p_game uuid, p_event_id text, p_added uuid[], p_removed uuid[])
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied'; end if;
  if coalesce(p_event_id, '') <> '' then
    update public.ss_games set calendar_event_id = p_event_id where id = p_game and calendar_event_id is distinct from p_event_id;
  end if;
  update public.ss_invites set cal_added_at = now() where game_id = p_game and member_id = any(coalesce(p_added, '{}'));
  update public.ss_invites set cal_added_at = null  where game_id = p_game and member_id = any(coalesce(p_removed, '{}'));
end $$;
revoke execute on function public.ss_srv_cal_done(text, uuid, text, uuid[], uuid[]) from public;
grant execute on function public.ss_srv_cal_done(text, uuid, text, uuid[], uuid[]) to anon, authenticated;

-- Jan 7 game: reuse the event already on the Shed calendar; Jake, Smith and Tyler were added by hand Dec 29.
update public.ss_games set calendar_event_id = 'uek56cmq3sujohg6qlq9t0bjkg' where id = 'f9808032-678a-49b6-bd1d-8550fc675f00';
update public.ss_invites i set cal_added_at = now() from public.ss_members m
 where m.id = i.member_id and i.game_id = 'f9808032-678a-49b6-bd1d-8550fc675f00' and i.response = 'yes' and m.name in ('Jake', 'Smith', 'Tyler');

insert into public.ss_settings (key, value) values ('calendar_id', to_jsonb('9l95135028q0r7me26jnug7v4g@group.calendar.google.com'::text))
on conflict (key) do nothing;
-- calendar_url + calendar_secret are set once Jake deploys the script.
