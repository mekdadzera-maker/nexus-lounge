-- Phase 2: remove legacy guest access and privatize chat attachments.
-- DO NOT apply until the token-based frontend and chat-attachments Edge Function
-- are deployed and guest/staff chat has been verified in production.

alter table public.chat_rooms enable row level security;
alter table public.support_messages enable row level security;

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
  with check (public.is_support_staff() and sender_role = 'Staff');

-- Remove the obsolete token column from the legacy room schema. The live audit
-- confirmed it contains no tokens; all current guest secrets live in the isolated
-- chat_guest_sessions table and are never selected by the staff dashboard.
do $migration$
begin
  if exists (select 1 from public.chat_rooms where guest_session_token is not null) then
    raise exception 'Legacy guest_session_token values remain; refusing to drop the column';
  end if;
end;
$migration$;

alter table public.chat_rooms drop column if exists guest_session_token;

revoke all privileges on table public.chat_rooms from anon, authenticated;
revoke all privileges on table public.support_messages from anon, authenticated;
grant select on table public.chat_rooms to authenticated;
grant update (is_unread_by_admin, last_message_at, last_message_preview)
  on table public.chat_rooms to authenticated;
grant select, insert on table public.support_messages to authenticated;

drop function if exists public.chat_start(text);
drop function if exists public.create_chat_room(text);
drop function if exists public.get_chat_messages(uuid);
drop function if exists public.send_customer_message(uuid, text, text, text, text, text);
drop function if exists public.chat_get_messages(uuid);
drop function if exists public.chat_send(uuid, text, text, text, text, text);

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

-- Fail safely rather than silently continuing if the expected bucket is absent.
do $$
begin
  if not exists (
    select 1
    from storage.buckets
    where id = 'chat-attachments'
  ) then
    raise exception 'Required storage bucket chat-attachments does not exist';
  end if;
end;
$$;

update storage.buckets
set public = false,
    file_size_limit = 10485760,
    allowed_mime_types = array[
      'image/jpeg','image/png','image/webp',
      'application/pdf','audio/webm','audio/mp4','audio/m4a'
    ]
where id = 'chat-attachments';

drop policy if exists "Anyone can upload chat attachments" on storage.objects;
drop policy if exists "Anyone can view chat attachments" on storage.objects;
drop policy if exists "Public can upload chat attachments" on storage.objects;
drop policy if exists "Public can view chat attachments" on storage.objects;
drop policy if exists "Chat attachments guest upload" on storage.objects;
drop policy if exists "Chat attachments guest read" on storage.objects;


-- Serialize attachment cleanup against guest message insertion. A tombstone is
-- written transactionally before Storage deletion; chat_send checks it under
-- the same advisory lock, preventing a check/delete race.
create table if not exists public.chat_attachment_cleanup (
  object_path text primary key,
  room_id uuid not null,
  created_at timestamptz not null default pg_catalog.now()
);

alter table public.chat_attachment_cleanup enable row level security;
revoke all privileges on table public.chat_attachment_cleanup from public, anon, authenticated;
grant select, insert on table public.chat_attachment_cleanup to service_role;

create or replace function public.chat_claim_attachment_cleanup(
  p_room uuid,
  p_path text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_path is null
     or length(p_path) > 260
     or p_path !~ ('^' || p_room::text || '/[0-9a-f-]{36}-[A-Za-z0-9._-]{0,180}$') then
    raise exception 'invalid attachment path';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_room::text || ':' || p_path, 0)
  );

  if exists (
    select 1 from public.support_messages
    where chat_room_id = p_room and file_url = p_path
  ) then
    return false;
  end if;

  insert into public.chat_attachment_cleanup (object_path, room_id)
  values (p_path, p_room)
  on conflict (object_path) do nothing;

  return true;
end;
$function$;

revoke all on function public.chat_claim_attachment_cleanup(uuid, text) from public, anon, authenticated;
grant execute on function public.chat_claim_attachment_cleanup(uuid, text) to service_role;
