-- Guest support chat authorization hardening.
-- Staged on security/guest-support-chat; do not apply to production until reviewed and tested.

alter table public.chat_rooms
  add column if not exists guest_session_token text;

alter table public.chat_rooms enable row level security;
alter table public.support_messages enable row level security;

-- Remove the legacy anonymous and admin-only chat policies.
drop policy if exists "Anyone can view chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can create chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can view messages" on public.support_messages;
drop policy if exists "Anyone can send messages" on public.support_messages;
drop policy if exists "Admins can view chat rooms" on public.chat_rooms;
drop policy if exists "Admins can update chat rooms" on public.chat_rooms;
drop policy if exists "Admins can view messages" on public.support_messages;
drop policy if exists "Admins can send messages" on public.support_messages;
drop policy if exists "Authenticated admins can view chat rooms" on public.chat_rooms;
drop policy if exists "Authenticated admins can update chat rooms" on public.chat_rooms;
drop policy if exists "Authenticated admins can view support messages" on public.support_messages;
drop policy if exists "Authenticated admins can send support messages" on public.support_messages;

-- Support inbox access must match the Admin + Staff roles accepted by the dashboard.
-- SECURITY DEFINER is limited to checking the caller's own profile and has a fixed search_path.
create or replace function public.is_support_staff()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $function$
  select exists (
    select 1
    from public.profiles
    where id = (select auth.uid())
      and lower(role) in ('admin', 'staff')
  );
$function$;

revoke all on function public.is_support_staff() from public;
grant execute on function public.is_support_staff() to authenticated;

create policy "Support staff can view chat rooms"
  on public.chat_rooms for select to authenticated
  using (public.is_support_staff());

create policy "Support staff can update chat rooms"
  on public.chat_rooms for update to authenticated
  using (public.is_support_staff())
  with check (public.is_support_staff());

create policy "Support staff can view support messages"
  on public.support_messages for select to authenticated
  using (public.is_support_staff());

create policy "Support staff can send support messages"
  on public.support_messages for insert to authenticated
  with check (public.is_support_staff());

-- Guests use only the token-verified RPCs; authenticated staff use the inbox policies above.
revoke all privileges on table public.chat_rooms from anon, authenticated;
revoke all privileges on table public.support_messages from anon, authenticated;
grant select on table public.chat_rooms to authenticated;
-- Staff only need to mark rooms read and update the latest-message preview.
-- Do not let dashboard users rotate guest tokens or edit room ownership/details.
grant update (is_unread_by_admin, last_message_at, last_message_preview)
  on table public.chat_rooms to authenticated;
grant select, insert on table public.support_messages to authenticated;

-- Remove the older tokenless guest-chat RPCs. They expose room creation,
-- message reads by room UUID alone, and message sending without a room secret.
drop function if exists public.create_chat_room(text);
drop function if exists public.get_chat_messages(uuid);
drop function if exists public.send_customer_message(uuid, text, text, text, text, text);

drop function if exists public.chat_start(text);
create function public.chat_start(p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_id uuid;
  v_token text;
begin
  if p_name is null or length(btrim(p_name)) = 0 or length(p_name) > 60 then
    raise exception 'invalid name';
  end if;

  -- Two independently generated UUIDs provide a high-entropy bearer secret.
  v_token := replace(pg_catalog.gen_random_uuid()::text, '-', '') ||
             replace(pg_catalog.gen_random_uuid()::text, '-', '');

  insert into public.chat_rooms (customer_name, guest_session_token, is_unread_by_admin)
  values (btrim(p_name), v_token, true)
  returning id into v_id;

  return jsonb_build_object('room_id', v_id, 'token', v_token);
end;
$function$;

drop function if exists public.chat_get_messages(uuid);
drop function if exists public.chat_get_messages(uuid, text);
create function public.chat_get_messages(p_room uuid, p_token text)
returns setof public.support_messages
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if p_token is null or not exists (
    select 1 from public.chat_rooms
    where id = p_room and guest_session_token = p_token
  ) then
    raise exception 'unauthorized';
  end if;

  return query
    select m.*
    from public.support_messages m
    where m.chat_room_id = p_room
    order by m.created_at asc;
end;
$function$;

drop function if exists public.chat_send(uuid, text, text, text, text, text);
drop function if exists public.chat_send(uuid, text, text, text, text, text, text);
create function public.chat_send(
  p_room uuid,
  p_token text,
  p_text text,
  p_type text default 'text',
  p_file_url text default null,
  p_file_name text default null,
  p_file_mime text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_token is null or not exists (
    select 1 from public.chat_rooms
    where id = p_room and guest_session_token = p_token
  ) then
    raise exception 'unauthorized';
  end if;

  if p_text is null or length(btrim(p_text)) = 0 or length(p_text) > 2000 then
    raise exception 'invalid message';
  end if;
  if p_type is null or p_type not in ('text', 'file', 'audio') then
    raise exception 'invalid type';
  end if;

  if p_type = 'text' then
    if p_file_url is not null or p_file_name is not null or p_file_mime is not null then
      raise exception 'unexpected attachment metadata';
    end if;
  else
    if p_file_url is null
       or p_file_url !~ ('^' || p_room::text || '/[0-9a-f-]{36}-[A-Za-z0-9._-]{0,180}$')
       or p_file_mime is null
       or p_file_mime not in (
         'image/jpeg','image/png','image/webp',
         'application/pdf','audio/webm','audio/mp4','audio/m4a'
       )
       or p_file_name is null
       or length(p_file_name) = 0
       or length(p_file_name) > 180
       or (p_type = 'audio' and p_file_mime not in ('audio/webm','audio/mp4','audio/m4a')) then
      raise exception 'invalid attachment path or type';
    end if;
  end if;

  insert into public.support_messages
    (chat_room_id, sender_role, message_text, message_type, file_url, file_name, file_mime)
  values
    (p_room, 'Customer', p_text, p_type, p_file_url, p_file_name, p_file_mime);

  update public.chat_rooms
     set last_message_at = now(),
         last_message_preview = left(p_text, 80),
         is_unread_by_admin = true
   where id = p_room;
end;
$function$;

revoke all on function public.chat_start(text) from public;
revoke all on function public.chat_get_messages(uuid, text) from public;
revoke all on function public.chat_send(uuid, text, text, text, text, text, text) from public;

grant execute on function public.chat_start(text) to anon, authenticated;
grant execute on function public.chat_get_messages(uuid, text) to anon, authenticated;
grant execute on function public.chat_send(uuid, text, text, text, text, text, text) to anon, authenticated;

-- Convert existing public attachment URLs to bucket-relative object paths before
-- making the bucket private. This preserves access to already-uploaded chat files.
update public.support_messages
set file_url = regexp_replace(
  file_url,
  '^https://zejraxsjieajrqsrcxhd[.]supabase[.]co/storage/v1/object/public/chat-attachments/',
  ''
)
where file_url like 'https://zejraxsjieajrqsrcxhd.supabase.co/storage/v1/object/public/chat-attachments/%'
  and split_part(
    regexp_replace(
      file_url,
      '^https://zejraxsjieajrqsrcxhd[.]supabase[.]co/storage/v1/object/public/chat-attachments/',
      ''
    ),
    '/',
    1
  ) = chat_room_id::text;

do $migration$
begin
  if exists (
    select 1
    from public.support_messages
    where file_url like 'https://%/storage/v1/object/public/chat-attachments/%'
  ) then
    raise exception 'Unconverted legacy chat attachment URLs remain; refusing to make the bucket private';
  end if;
end;
$migration$;

-- Private attachment storage. The chat-attachments Edge Function uses the service role
-- only after verifying a guest room token or an authenticated staff/admin profile.
update storage.buckets
set public = false,
    file_size_limit = 10485760,
    allowed_mime_types = array[
      'image/jpeg','image/png','image/webp',
      'application/pdf','audio/webm','audio/mp4','audio/m4a'
    ]
where id = 'chat-attachments';

-- Remove legacy public object access and direct client uploads.
drop policy if exists "Anyone can upload chat attachments" on storage.objects;
drop policy if exists "Anyone can view chat attachments" on storage.objects;
drop policy if exists "Public can upload chat attachments" on storage.objects;
drop policy if exists "Public can view chat attachments" on storage.objects;
drop policy if exists "Chat attachments guest upload" on storage.objects;
drop policy if exists "Chat attachments guest read" on storage.objects;
