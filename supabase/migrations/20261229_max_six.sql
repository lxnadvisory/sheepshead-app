-- Applied live Dec 29 (Jake: "every game should be 6 and then waitlist").
alter table public.ss_games alter column max_seats set default 6;
update public.ss_games set max_seats = 6 where id = 'f9808032-678a-49b6-bd1d-8550fc675f00';
-- ss__start_game: coalesce(p_max, 7) -> coalesce(p_max, 6) (replaced in place).

-- Dec 29 follow-up (applied live): every start path now seats 6.
-- ss_srv_act start_game (by text) passed 7 -> 6; ss_start_game (player page) passed 7 -> 6;
-- ss__start_game and ss_admin_start_game p_max DEFAULT 7 -> DEFAULT 6.
