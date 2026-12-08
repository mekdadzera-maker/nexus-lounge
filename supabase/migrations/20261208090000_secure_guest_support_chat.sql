-- Guest support chat authorization hardening.
-- This migration is staged in Git only; it is not applied to the live project yet.

alter table public.chat_rooms
  add column if not exists guest_session_token text;

drop policy if exists "Anyone can view chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can create chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can view messages" on public.support_messages;
drop policy if exists "Anyone can send messages" on public.support_messages;

-- Admin dashboard continues to use direct table access, but only for authenticated admins.
drop policy if exists "Admins can view chat rooms" on public.chat_rooms;
drop policy if exists "Admins can update chat rooms" on public.chat_rooms;
drop policy if exists "Admins can view messages" on public.support_messages;
drop policy if exists "Admins can send messages" on public.support_messages;

create policy "Authenticated admins can view chat rooms"
  on public.chat_rooms for select to authenticated
  using (public.is_admin());

create policy "Authenticated admins can update chat rooms"
  on public.chat_rooms for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

create policy "Authenticated admins can view support messages"
  on public.support_messages for select to authenticated
  using (public.is_admin());

create policy "Authenticated admins can send support messages"
  on public.support_messages for insert to authenticated
  with check (public.is_admin());

-- Direct anonymous table access is not part of the guest API.
revoke all on public.chat_rooms from anon;
revoke all on public.support_messages from anon;

-- Keep the admin frontend's existing authenticated table workflow.
grant select, update on public.chat_rooms to authenticated;
grant select, insert on public.support_messages to authenticated;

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
  if p_type not in ('text', 'file', 'audio') then
    raise exception 'invalid type';
  end if;
  if p_type = 'text' then
    if p_file_url is not null then raise exception 'unexpected file'; end if;
  else
    if p_file_url is null
       or left(p_file_url, length(p_room::text || '/')) <> p_room::text || '/'
       or position('..' in p_file_url) > 0
       or position('?' in p_file_url) > 0
       or position('#' in p_file_url) > 0
       or p_file_mime not in ('image/jpeg','image/png','image/webp','application/pdf','audio/webm','audio/mp4','audio/m4a') then
      raise exception 'invalid attachment path or type';
    end if;
  end if;

  insert into public.support_messages
    (chat_room_id, sender_role, message_text, message_type, file_url, file_name, file_mime)
  values
    (p_room, 'Customer', p_text, p_type, p_file_url, left(p_file_name, 200), left(p_file_mime, 100));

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


-- Private attachment storage. Access is mediated by the chat-attachments Edge Function,
-- which verifies a guest room token or an authenticated staff/admin profile before signing URLs.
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
