-- Nexus Lounge production schema baseline for isolated staging.
-- Schema only: no production records or customer data are copied.
-- Keep legacy chat/storage policies here so Phase 1 and Phase 2 can be tested
-- against the same starting security posture as production.

create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;

create table public.stations (
  id text primary key,
  name text not null,
  category text not null,
  level text not null,
  description text,
  status text default 'Available',
  created_at timestamp without time zone default now(),
  pos_x numeric,
  pos_y numeric
);

create table public.pricing_tiers (
  id serial primary key,
  station_category text not null,
  label text not null,
  price integer not null,
  duration_minutes integer,
  start_time text,
  end_time text
);

create table public.venue_settings (
  id serial primary key,
  name text,
  address text,
  hours text,
  opening_time text default '10:00',
  closing_time text default '03:00',
  display_closing_string text default '3 AM',
  current_rating numeric default 5.0,
  alarm_sound_url text default 'chime'
);

create table public.bookings (
  id serial primary key,
  station_id text references public.stations(id),
  full_name text not null,
  contact_method text,
  contact_value text,
  booking_date date,
  start_time time without time zone,
  mode text,
  quantity integer default 1,
  total_due integer,
  created_at timestamp without time zone default now(),
  status text default 'Pending',
  end_time text,
  user_id uuid references auth.users(id),
  reservation_code text
);

create table public.profiles (
  id uuid primary key references auth.users(id),
  email text,
  role text default 'customer',
  created_at timestamp without time zone default now()
);

create table public.chat_rooms (
  id uuid primary key default gen_random_uuid(),
  customer_name text not null,
  guest_session_token text,
  last_message_at timestamp without time zone default now(),
  last_message_preview text,
  is_unread_by_admin boolean default true,
  created_at timestamp without time zone default now()
);

create table public.support_messages (
  id uuid primary key default gen_random_uuid(),
  chat_room_id uuid references public.chat_rooms(id) on delete cascade,
  sender_role text not null,
  message_text text not null,
  created_at timestamp without time zone default now(),
  message_type text default 'text',
  file_url text,
  file_name text,
  file_mime text
);

alter table public.stations enable row level security;
alter table public.pricing_tiers enable row level security;
alter table public.venue_settings enable row level security;
alter table public.bookings enable row level security;
alter table public.profiles enable row level security;
alter table public.chat_rooms enable row level security;
alter table public.support_messages enable row level security;

create or replace function public.is_admin()
returns boolean language sql stable security definer
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer
as $$
begin
  insert into public.profiles (id, email, role)
  values (new.id, new.email, 'customer');
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

create or replace function public.release_ended_stations()
returns void language plpgsql security definer
set search_path = public
as $$
declare
  v_now timestamp := (now() at time zone 'Africa/Algiers');
begin
  update public.stations s
     set status = 'Available'
   where s.status = 'Occupied'
     and not exists (
       select 1
       from (
         select b.station_id,
                (b.booking_date + b.start_time) as st,
                case
                  when b.end_time ~ '^\\d{1,2}:\\d{2}(:\\d{2})?$' then
                    (b.booking_date + b.end_time::time)
                    + case when b.end_time::time <= b.start_time then interval '1 day' else interval '0 day' end
                  else (b.booking_date + b.start_time) + make_interval(mins => 30 * coalesce(b.quantity, 1))
                end as en
         from public.bookings b
         where coalesce(b.status, '') <> 'Completed'
           and b.booking_date is not null and b.start_time is not null
       ) x
       where x.station_id = s.id and x.st <= v_now and v_now < x.en
     );
end;
$$;

-- Legacy public chat RPCs are intentionally present only in the staging baseline.
create or replace function public.chat_start(p_name text)
returns uuid language plpgsql security definer set search_path = public
as $$
declare v_id uuid;
begin
  if p_name is null or length(btrim(p_name)) = 0 or length(p_name) > 60 then
    raise exception 'invalid name';
  end if;
  insert into public.chat_rooms(customer_name, is_unread_by_admin)
  values (btrim(p_name), true) returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.create_chat_room(p_name text)
returns uuid language plpgsql security definer set search_path = public
as $$
declare v_id uuid;
begin
  if p_name is null or length(btrim(p_name)) = 0 or length(p_name) > 80 then
    raise exception 'invalid name';
  end if;
  insert into public.chat_rooms(customer_name, is_unread_by_admin)
  values (btrim(p_name), true) returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.chat_get_messages(p_room uuid)
returns setof public.support_messages language sql stable security definer
set search_path = public
as $$
  select * from public.support_messages
  where chat_room_id = p_room order by created_at asc;
$$;

create or replace function public.get_chat_messages(p_room uuid)
returns setof public.support_messages language sql stable security definer
set search_path = public
as $$
  select * from public.support_messages
  where chat_room_id = p_room order by created_at asc;
$$;

create or replace function public.chat_send(
  p_room uuid, p_text text, p_type text default 'text',
  p_file_url text default null, p_file_name text default null,
  p_file_mime text default null
)
returns void language plpgsql security definer set search_path = public
as $$
declare
  v_prefix text := 'https://zejraxsjieajrqsrcxhd.supabase.co/storage/v1/object/public/chat-attachments/' || p_room::text || '/';
begin
  if not exists (select 1 from public.chat_rooms where id = p_room) then
    raise exception 'unknown room';
  end if;
  if p_text is null or length(btrim(p_text)) = 0 or length(p_text) > 2000 then
    raise exception 'invalid message';
  end if;
  if p_type not in ('text', 'file', 'audio') then raise exception 'invalid type'; end if;
  if p_type = 'text' then
    if p_file_url is not null then raise exception 'unexpected file'; end if;
  elsif p_file_url is null or left(p_file_url, length(v_prefix)) <> v_prefix then
    raise exception 'invalid file url';
  end if;
  insert into public.support_messages
    (chat_room_id, sender_role, message_text, message_type, file_url, file_name, file_mime)
  values (p_room, 'Customer', p_text, p_type, p_file_url, left(p_file_name, 200), left(p_file_mime, 100));
  update public.chat_rooms
  set last_message_at = now(), last_message_preview = left(p_text, 80), is_unread_by_admin = true
  where id = p_room;
end;
$$;

create or replace function public.send_customer_message(
  p_room uuid, p_text text, p_type text default 'text',
  p_file_url text default null, p_file_name text default null,
  p_file_mime text default null
)
returns void language plpgsql security definer set search_path = public
as $$
begin
  if not exists (select 1 from public.chat_rooms where id = p_room) then raise exception 'room not found'; end if;
  if p_text is null or length(btrim(p_text)) = 0 or length(p_text) > 2000 then raise exception 'invalid message'; end if;
  if p_type not in ('text', 'file', 'audio') then raise exception 'invalid type'; end if;
  if p_file_url is not null and p_file_url not like 'https://zejraxsjieajrqsrcxhd.supabase.co/storage/v1/object/public/chat-attachments/%' then
    raise exception 'invalid file url';
  end if;
  insert into public.support_messages
    (chat_room_id, sender_role, message_text, message_type, file_url, file_name, file_mime)
  values (p_room, 'Customer', p_text, p_type, p_file_url, p_file_name, p_file_mime);
  update public.chat_rooms
  set last_message_at = now(), last_message_preview = left(p_text, 80), is_unread_by_admin = true
  where id = p_room;
end;
$$;

create policy "Admins can delete bookings" on public.bookings for delete using (public.is_admin());
create policy "Admins can update bookings" on public.bookings for update using (public.is_admin());
create policy "Admins can view all bookings" on public.bookings for select using (public.is_admin());
create policy "Anyone can create bookings" on public.bookings for insert with check (true);
create policy "Users can read their own bookings" on public.bookings for select using (auth.uid() = user_id);

create policy "Admins can update chat rooms" on public.chat_rooms for update using (public.is_admin());
create policy "Admins can view chat rooms" on public.chat_rooms for select using (public.is_admin());
create policy "Anyone can create chat rooms" on public.chat_rooms for insert with check (true);
create policy "Anyone can view chat rooms" on public.chat_rooms for select using (true);

create policy "Admins can modify pricing" on public.pricing_tiers for all using (public.is_admin());
create policy "Public can view pricing" on public.pricing_tiers for select using (true);

create policy "Admins can view all profiles" on public.profiles for select using (public.is_admin());
create policy "Users can view own profile" on public.profiles for select using (auth.uid() = id);

create policy "Admins can modify stations" on public.stations for all using (public.is_admin());
create policy "Public can view stations" on public.stations for select using (true);

create policy "Admins can send messages" on public.support_messages for insert with check (public.is_admin());
create policy "Admins can view messages" on public.support_messages for select using (public.is_admin());
create policy "Anyone can send messages" on public.support_messages for insert with check (true);
create policy "Anyone can view messages" on public.support_messages for select using (true);

create policy "Admins can modify venue settings" on public.venue_settings for all using (public.is_admin());
create policy "Public can view venue settings" on public.venue_settings for select using (true);

-- Match current production bucket configuration; Phase 2 will make chat-attachments private.
insert into storage.buckets (id, name, public, file_size_limit)
values
  ('chat-attachments', 'chat-attachments', true, 10485760),
  ('alarm-sounds', 'alarm-sounds', true, 5242880)
on conflict (id) do update
set public = excluded.public, file_size_limit = excluded.file_size_limit;

create policy "Anyone can upload chat attachments" on storage.objects
for insert with check (bucket_id = 'chat-attachments');
create policy "Anyone can view chat attachments" on storage.objects
for select using (bucket_id = 'chat-attachments');
create policy "Admins can upload alarm sounds" on storage.objects
for insert with check (bucket_id = 'alarm-sounds' and public.is_admin());
create policy "Admins can delete alarm sounds" on storage.objects
for delete using (bucket_id = 'alarm-sounds' and public.is_admin());
