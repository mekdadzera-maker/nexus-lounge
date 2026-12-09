-- Additive attachment-cleanup coordination. Apply with Phase 1 before
-- deploying the new chat Edge Functions. The destructive public-access cleanup
-- remains deferred in supabase/rollout-pending until end-to-end verification.

create table if not exists public.chat_attachment_cleanup_requests (
  room_id uuid not null,
  object_path text not null,
  requested_at timestamptz not null default pg_catalog.now(),
  primary key (room_id, object_path)
);

alter table public.chat_attachment_cleanup_requests enable row level security;
revoke all on table public.chat_attachment_cleanup_requests
  from public, anon, authenticated, service_role;

create or replace function public.chat_request_attachment_cleanup(
  p_room uuid,
  p_token text,
  p_path text,
  p_staff_user_id uuid default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_token is not null then
    if not exists (
      select 1 from public.chat_guest_sessions
      where room_id = p_room
        and token_hash = encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')
        and expires_at > pg_catalog.now()
    ) then
      raise exception 'unauthorized';
    end if;
  elsif p_staff_user_id is not null then
    if not exists (
      select 1 from public.profiles
      where id = p_staff_user_id
        and role in ('Admin', 'admin', 'Staff', 'staff')
    ) then
      raise exception 'unauthorized';
    end if;
  else
    raise exception 'unauthorized';
  end if;

  if p_path is null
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

  insert into public.chat_attachment_cleanup_requests (room_id, object_path)
  values (p_room, p_path)
  on conflict (room_id, object_path) do nothing;

  return true;
end;
$function$;

revoke all on function public.chat_request_attachment_cleanup(uuid, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.chat_request_attachment_cleanup(uuid, text, text, uuid)
  to service_role;

create or replace function public.chat_send(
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
    select 1 from public.chat_guest_sessions
    where room_id = p_room and token_hash = encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex') and expires_at > pg_catalog.now()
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

    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_room::text || ':' || p_file_url, 0)
    );

    if exists (
      select 1 from public.chat_attachment_cleanup_requests
      where room_id = p_room and object_path = p_file_url
    ) then
      raise exception 'attachment cleanup already requested';
    end if;
  end if;

  insert into public.support_messages
    (chat_room_id, sender_role, message_text, message_type, file_url, file_name, file_mime)
  values
    (p_room, 'Customer', p_text, p_type, p_file_url, p_file_name, p_file_mime);

  update public.chat_rooms
     set last_message_at = pg_catalog.now(),
         last_message_preview = left(p_text, 80),
         is_unread_by_admin = true
   where id = p_room;
end;
$function$;

revoke all on function public.chat_send(uuid, text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.chat_send(uuid, text, text, text, text, text, text)
  to service_role;


-- Apply the same lock to every message insertion path, including authenticated
-- staff inserts made directly through the Data API. This prevents a staff insert
-- from linking an object after a cleanup request has reserved it.
create or replace function public.guard_chat_attachment_cleanup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.file_url is not null then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(new.chat_room_id::text || ':' || new.file_url, 0)
    );

    if exists (
      select 1 from public.chat_attachment_cleanup_requests
      where room_id = new.chat_room_id and object_path = new.file_url
    ) then
      raise exception 'attachment cleanup already requested';
    end if;
  end if;

  return new;
end;
$function$;

revoke all on function public.guard_chat_attachment_cleanup() from public, anon, authenticated;

drop trigger if exists guard_chat_attachment_cleanup on public.support_messages;
create trigger guard_chat_attachment_cleanup
  before insert or update of chat_room_id, file_url
  on public.support_messages
  for each row
  execute function public.guard_chat_attachment_cleanup();
