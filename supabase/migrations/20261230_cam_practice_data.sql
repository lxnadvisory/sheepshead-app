-- Camera experiment: keep practice hands and every photo Claude reads, so runs can be reviewed
-- and the photos become training data. Real tables are untouched. (Jake OK'd Dec 29, 2026.)
alter table public.cam_hands add column if not exists practice boolean not null default false;
alter table public.cam_hands add column if not exists hand_key uuid;

create table if not exists public.cam_photos (
  id uuid primary key,
  created_at timestamptz not null default now(),
  hand_key uuid,                 -- matches cam_hands.hand_key (a hand that was never saved still has its photos)
  practice boolean not null default true,
  kind text,                     -- auto | manual | trick
  model text,
  image text not null,           -- base64 JPEG of the cropped middle of the table
  crop jsonb,
  read jsonb,                    -- what Claude said
  trick int, before int,
  final jsonb,                   -- the cards that were really there (set at hand end)
  usage jsonb,
  app_version text
);
create index if not exists cam_photos_hand on public.cam_photos (hand_key);
alter table public.cam_photos enable row level security;
-- The phone can only add photos; nobody can read them back through the app's key. Final labels live in cam_hands.tricks (each play keeps the id of the photo it came from).
create policy "cam_photos insert" on public.cam_photos for insert to anon, authenticated with check (true);
