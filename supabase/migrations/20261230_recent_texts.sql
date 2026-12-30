-- The Mench's short memory: a player's own last few texts and the replies they got,
-- so "what about Tyler?" makes sense. Read-only, server secret required.
create or replace function public.ss_srv_recent_texts(p_secret text, p_member uuid, p_before bigint, p_preview boolean default false)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if not public.ss_secret_ok(p_secret) then raise exception 'denied' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('they_said', left(t.body, 300), 'you_said', t.reply) order by t.id), '[]'::jsonb)
    from (select i.id, i.body, i.reply from public.ss_inbox i
          where i.member_id = p_member and i.preview = coalesce(p_preview, false)
            and (p_before is null or i.id < p_before) and i.received_at > now() - interval '6 hours'
          order by i.id desc limit 6) t);
end $$;
