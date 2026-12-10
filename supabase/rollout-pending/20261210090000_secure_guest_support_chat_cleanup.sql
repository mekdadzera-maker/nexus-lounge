-- DEFERRED PHASE 2 MIGRATION.
-- This file is intentionally outside supabase/migrations so an ordinary
-- "supabase db push" cannot apply destructive cleanup before the new frontend
-- and Edge Functions have been deployed and verified.
-- First validate Phase 1 + attachment-cleanup coordination and all four Edge
-- Functions on a separate non-production Supabase project. Point Vercel Preview
-- at that same project; do not assume preview credentials are isolated.
-- For production, apply the additive migrations, deploy functions, deploy the
-- frontend, and verify the live flow before moving this file into migrations.
-- If no non-production Supabase project is available, stop and request explicit
-- approval before testing against production. Do not create a paid Supabase branch.
-- Only then move this file into supabase/migrations using the version below
-- and run the migration push. This migration removes legacy public access and
-- makes chat-attachments private; it is not a rollback migration.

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

revoke all privileges on table public.chat_rooms from public, anon, authenticated;
revoke all privileges on table public.support_messages from public, anon, authenticated;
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

-- Tighten the remaining SECURITY DEFINER entry points after removing the
-- legacy chat RPCs. Trigger/event-trigger functions are not client APIs.
revoke all privileges on function public.release_ended_stations()
  from public, anon, authenticated;
grant execute on function public.release_ended_stations() to service_role;

revoke all privileges on function public.handle_new_user()
  from public, anon, authenticated;
revoke all privileges on function public.rls_auto_enable()
  from public, anon, authenticated;

-- is_admin() remains used by non-chat authenticated RLS policies. Keep it
-- callable by authenticated staff while removing anonymous/PUBLIC execution.
alter function public.is_admin() set search_path = '';
revoke all privileges on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated, service_role;

-- Keep the auth trigger function independent of caller-controlled schemas.
alter function public.handle_new_user() set search_path = '';

-- The staff support panel uses Supabase Realtime for room and message updates.
-- The isolated staging baseline may not have preserved publication membership.
do $publication$
begin
  if exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_catalog.pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'chat_rooms'
    ) then
      execute 'alter publication supabase_realtime add table public.chat_rooms';
    end if;

    if not exists (
      select 1 from pg_catalog.pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'support_messages'
    ) then
      execute 'alter publication supabase_realtime add table public.support_messages';
    end if;
  end if;
end;
$publication$;
