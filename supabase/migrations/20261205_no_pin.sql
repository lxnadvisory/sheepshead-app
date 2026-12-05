-- Dec 5, 2026: Jake chose to remove the PIN. Anyone with the app address can
-- score games and edit Players (phones/emails public by his choice).
-- The Schedule tab stays organizer-only: ss_admin_* functions now also accept
-- an organizer's personal-link token in the x-ss-admin request header.

create policy "players anon all" on public.players for all to anon using (true) with check (true);
create policy "sessions anon write" on public.sessions for all to anon using (true) with check (true);
create policy "hands anon write" on public.hands for all to anon using (true) with check (true);
create policy "night_shares anon insert" on public.night_shares for insert to anon with check (true);
grant select, insert, update, delete on public.players, public.sessions, public.hands to anon;
grant insert on public.night_shares to anon;

create or replace function public.ss__admin_from_header() returns uuid
language sql stable security definer set search_path = '' as $$
  select m.id from public.ss_members m
  where m.is_admin and m.active
    and m.token = nullif(nullif(current_setting('request.headers', true), '')::json ->> 'x-ss-admin', '')
$$;

create or replace function public.ss__require_admin() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.is_shed_member() or public.ss__admin_from_header() is not null then return; end if;
  raise exception 'Open your personal link on this phone to use Schedule' using errcode = '42501';
end $$;

create or replace function public.ss_admin_whoami() returns uuid
language sql stable security definer set search_path = '' as $$
  select public.ss__admin_from_header()
$$;

-- Tonight's scheduled games for Game Night setup (public: when, where, who's in)
create or replace function public.ss_tonight() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', g.id, 'when', public.ss_when(g.starts_at), 'venue', v.name,
    'player_ids', (select coalesce(jsonb_agg(m.player_id order by i.responded_at), '[]') from public.ss_invites i
                   join public.ss_members m on m.id = i.member_id
                   where i.game_id = g.id and i.response = 'yes' and m.player_id is not null)) order by g.starts_at), '[]')
  from public.ss_games g left join public.ss_venues v on v.id = g.venue_id
  where g.status in ('open', 'on') and g.starts_at between now() - interval '10 hours' and now() + interval '16 hours'
$$;

revoke execute on function public.ss__admin_from_header() from public, anon, authenticated;
revoke execute on function public.ss_admin_whoami() from public;
revoke execute on function public.ss_tonight() from public;
grant execute on function public.ss_admin_whoami() to anon, authenticated;
grant execute on function public.ss_tonight() to anon, authenticated;
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'ss\_admin\_%' loop
    execute format('grant execute on function %s to anon', f.sig);
  end loop;
end $$;
