-- Phase 1: additive guest support chat upgrade.
-- Apply while the existing production frontend is still live.
-- This adds token-based RPCs without removing legacy RPCs/policies or changing
-- attachment visibility. Deploy the Edge Functions and updated frontend next.
-- Apply the cleanup migration only after the new frontend is verified.

-- Store bearer secrets separately from staff-visible room rows.
create table if not exists public.chat_guest_sessions (
  room_id uuid primary key references public.chat_rooms(id) on delete cascade,
  token text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 days')
);
-- Also upgrade an existing Phase 1 table if this migration is reapplied after an earlier rollout.
alter table public.chat_guest_sessions
  add column if not exists expires_at timestamptz not null default (now() + interval '30 days');
alter table public.chat_guest_sessions enable row level security;
revoke all on table public.chat_guest_sessions from public, anon, authenticated;
grant select on table public.chat_guest_sessions to service_role;

create or replace function public.chat_start_secure(p_name text)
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

  v_token := replace(pg_catalog.gen_random_uuid()::text, '-', '') ||
             replace(pg_catalog.gen_random_uuid()::text, '-', '');

  insert into public.chat_rooms (customer_name, is_unread_by_admin)
  values (btrim(p_name), true)
  returning id into v_id;

  insert into public.chat_guest_sessions (room_id, token)
  values (v_id, v_token);

  return jsonb_build_object('room_id', v_id, 'token', v_token);
end;
$function$;

create or replace function public.chat_get_messages(p_room uuid, p_token text)
returns setof public.support_messages
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if p_token is null or not exists (
    select 1 from public.chat_guest_sessions
    where room_id = p_room and token = p_token and expires_at > pg_catalog.now()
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
    where room_id = p_room and token = p_token and expires_at > pg_catalog.now()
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

  if p_type <> 'text' then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_room::text || ':' || p_file_url, 0)
    );
    if exists (
      select 1 from public.chat_attachment_cleanup
      where object_path = p_file_url and room_id = p_room
    ) then
      raise exception 'attachment cleanup already claimed';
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

-- Only the trusted chat-start Edge Function may create guest rooms.
revoke all on function public.chat_start_secure(text) from public, anon, authenticated;
grant execute on function public.chat_start_secure(text) to service_role;

-- Guest reads use their per-room bearer token. Guest writes go through the
-- chat-message Edge Function, which enforces the Upstash rate limit.
revoke all on function public.chat_get_messages(uuid, text) from public, anon, authenticated;
grant execute on function public.chat_get_messages(uuid, text) to anon, authenticated;

revoke all on function public.chat_send(uuid, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.chat_send(uuid, text, text, text, text, text, text) to service_role;
