-- Intro goes out as ONE text with the personal link near the end, so it can't
-- arrive before the intro (Jake, Dec 28).
create or replace function public.ss__send_intro(p_member uuid, p_body text default null) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  m public.ss_members;
  live boolean := (public.ss_setting('texting_mode') #>> '{}') = 'live';
  body text;
  link_line text;
begin
  select * into m from public.ss_members where id = p_member;
  if not found or not m.active or m.sms_status = 'opted_out' or public.ss_member_phone(m.id) is null then return false; end if;
  body := replace(coalesce(nullif(trim(p_body), ''), public.ss_setting('intro_text') #>> '{}'), '{name}', m.name);
  link_line := 'YOUR LINK (games, your circle, what you owe): ' || public.ss_link(m.id);
  if body ~* 'Reply STOP' then
    body := regexp_replace(body, '(\s*)(Reply STOP)', E'\n\n' || link_line || E'\n\n\\2', 'i');
  else
    body := body || E'\n\n' || link_line;
  end if;
  perform public.ss_queue(m.id, 'intro', body);
  if live then update public.ss_members set intro_sent_at = now() where id = m.id; end if;
  return true;
end $$;
revoke all on function public.ss__send_intro(uuid, text) from public, anon, authenticated;

-- Sign-up question on the Players form: "Want game invites by text?" Yes / No.
-- Yes records consent (same table as lxnadvisory.com/shed/join) and opts in.
-- No opts out; texting START to the Mench later opts them back in.
create or replace function public.ss_signup_texting(p_player uuid, p_yes boolean, p_consent text default '', p_url text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  pl public.players;
  mid uuid;
  ph text;
begin
  select * into pl from public.players where id = p_player;
  if not found then raise exception 'not saved yet'; end if;
  -- only right after a new player is added, and only once
  if pl.created_at < now() - interval '1 hour' then raise exception 'Only for new sign-ups'; end if;
  select id into mid from public.ss_members where player_id = p_player;
  if mid is null then perform public.ss__sync_members(); select id into mid from public.ss_members where player_id = p_player; end if;
  if (select sms_status from public.ss_members where id = mid) <> 'none' then
    return jsonb_build_object('sms_status', (select sms_status from public.ss_members where id = mid), 'unchanged', true);
  end if;
  ph := public.ss_member_phone(mid);
  if ph is null then raise exception 'no mobile number'; end if;
  if p_yes then
    update public.ss_members set sms_status = 'opted_in', opted_in_at = now() where id = mid;
    insert into public.sms_optins(program, name, phone, consent_text, source_url, status)
    values ('shed', trim(coalesce(pl.first_name, '') || ' ' || coalesce(pl.last_name, '')), ph, coalesce(p_consent, ''), coalesce(p_url, ''), 'active');
  else
    update public.ss_members set sms_status = 'opted_out' where id = mid;
  end if;
  return jsonb_build_object('sms_status', case when p_yes then 'opted_in' else 'opted_out' end);
end $$;
revoke all on function public.ss_signup_texting(uuid, boolean, text, text) from public;
grant execute on function public.ss_signup_texting(uuid, boolean, text, text) to anon, authenticated;
