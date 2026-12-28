
begin;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated;

alter table public.chat_rooms
  add column if not exists guest_token_hash text;

create or replace function private.is_staff_or_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = (select auth.uid())
      and lower(coalesce(p.role, '')) in ('admin', 'staff')
  );
$$;
revoke all on function private.is_staff_or_admin() from public;
grant execute on function private.is_staff_or_admin() to anon, authenticated;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = (select auth.uid())
      and lower(coalesce(p.role, '')) = 'admin'
  );
$$;
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated;

alter table public.chat_rooms enable row level security;
alter table public.support_messages enable row level security;

drop policy if exists "Admins can update chat rooms" on public.chat_rooms;
drop policy if exists "Admins can view chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can create chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can view chat rooms" on public.chat_rooms;

drop policy if exists "Admins can send messages" on public.support_messages;
drop policy if exists "Admins can view messages" on public.support_messages;
drop policy if exists "Anyone can send messages" on public.support_messages;
drop policy if exists "Anyone can view messages" on public.support_messages;

revoke all on table public.chat_rooms from anon, authenticated;
revoke all on table public.support_messages from anon, authenticated;
grant select, update on table public.chat_rooms to authenticated;
grant select, insert on table public.support_messages to authenticated;

create policy "Support staff can view chat rooms"
on public.chat_rooms
for select
to authenticated
using ((select private.is_staff_or_admin()));

create policy "Support staff can update chat rooms"
on public.chat_rooms
for update
to authenticated
using ((select private.is_staff_or_admin()))
with check ((select private.is_staff_or_admin()));

create policy "Support staff can view messages"
on public.support_messages
for select
to authenticated
using ((select private.is_staff_or_admin()));

create policy "Support staff can send messages"
on public.support_messages
for insert
to authenticated
with check (
  sender_role = 'Staff'
  and (select private.is_staff_or_admin())
);

drop policy if exists "Support staff can view matching customer bookings" on public.bookings;
create policy "Support staff can view matching customer bookings"
on public.bookings
for select
to authenticated
using (
  (select private.is_staff_or_admin())
  and exists (
    select 1
    from public.chat_rooms r
    where r.customer_name = bookings.full_name
  )
);

update storage.buckets
set public = false
where id = 'chat-attachments';

drop policy if exists "Anyone can upload chat attachments" on storage.objects;
drop policy if exists "Anyone can view chat attachments" on storage.objects;
drop policy if exists "Chat guests and staff can access room attachments" on storage.objects;
drop policy if exists "Chat guests can upload room attachments" on storage.objects;
drop policy if exists "Support staff can upload room attachments" on storage.objects;

create policy "Chat guests and staff can access room attachments"
on storage.objects
for select
to anon, authenticated
using (
  bucket_id = 'chat-attachments'
  and (
    (select private.is_staff_or_admin())
    or exists (
      select 1
      from public.chat_rooms r
      where r.id::text = (storage.foldername(name))[1]
        and r.guest_token_hash is not null
        and r.guest_token_hash = (storage.foldername(name))[2]
    )
  )
);

create policy "Chat guests can upload room attachments"
on storage.objects
for insert
to anon, authenticated
with check (
  bucket_id = 'chat-attachments'
  and exists (
    select 1
    from public.chat_rooms r
    where r.id::text = (storage.foldername(name))[1]
      and r.guest_token_hash is not null
      and r.guest_token_hash = (storage.foldername(name))[2]
  )
);

create policy "Support staff can upload room attachments"
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'chat-attachments'
  and (select private.is_staff_or_admin())
  and exists (
    select 1
    from public.chat_rooms r
    where r.id::text = (storage.foldername(name))[1]
  )
);

drop function if exists public.chat_get_messages(uuid);
drop function if exists public.chat_send(uuid, text, text, text, text, text);
drop function if exists public.chat_start(text);

create function public.chat_start(p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_token text;
  v_token_hash text;
begin
  if p_name is null or length(btrim(p_name)) = 0 or length(p_name) > 60 then
    raise exception 'invalid name';
  end if;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_token_hash := encode(extensions.digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex');

  insert into public.chat_rooms (customer_name, guest_token_hash, is_unread_by_admin)
  values (btrim(p_name), v_token_hash, true)
  returning id into v_id;

  return jsonb_build_object(
    'room_id', v_id,
    'access_token', v_token
  );
end;
$$;

create function public.chat_get_messages(p_room uuid, p_token text)
returns setof public.support_messages
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_token_hash text;
begin
  if p_token is null or length(p_token) <> 64 then
    raise exception 'unauthorized';
  end if;

  v_token_hash := encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex');

  if not exists (
    select 1
    from public.chat_rooms r
    where r.id = p_room
      and r.guest_token_hash = v_token_hash
  ) then
    raise exception 'unauthorized';
  end if;

  return query
    select m.*
    from public.support_messages m
    where m.chat_room_id = p_room
    order by m.created_at asc;
end;
$$;

create function public.chat_send(
  p_room uuid,
  p_token text,
  p_text text,
  p_type text,
  p_file_path text,
  p_file_name text,
  p_file_mime text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token_hash text;
  v_prefix text;
begin
  if p_token is null or length(p_token) <> 64 then
    raise exception 'unauthorized';
  end if;

  v_token_hash := encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex');

  if not exists (
    select 1
    from public.chat_rooms r
    where r.id = p_room
      and r.guest_token_hash = v_token_hash
  ) then
    raise exception 'unauthorized';
  end if;

  if p_text is null or length(btrim(p_text)) = 0 or length(p_text) > 2000 then
    raise exception 'invalid message';
  end if;

  if p_type not in ('text', 'file', 'audio') then
    raise exception 'invalid type';
  end if;

  v_prefix := p_room::text || '/' || v_token_hash || '/';

  if p_type = 'text' then
    if p_file_path is not null then
      raise exception 'unexpected file';
    end if;
  else
    if p_file_path is null
       or length(p_file_path) > 500
       or position('..' in p_file_path) > 0
       or left(p_file_path, length(v_prefix)) <> v_prefix then
      raise exception 'invalid attachment path';
    end if;
  end if;

  insert into public.support_messages (
    chat_room_id, sender_role, message_text, message_type,
    file_url, file_name, file_mime
  )
  values (
    p_room, 'Customer', p_text, p_type,
    p_file_path, left(p_file_name, 200), left(p_file_mime, 100)
  );

  update public.chat_rooms
  set last_message_at = now(),
      last_message_preview = left(p_text, 80),
      is_unread_by_admin = true
  where id = p_room;
end;
$$;

revoke all on function public.chat_start(text) from public;
revoke all on function public.chat_get_messages(uuid, text) from public;
revoke all on function public.chat_send(uuid, text, text, text, text, text, text) from public;
grant execute on function public.chat_start(text) to anon, authenticated;
grant execute on function public.chat_get_messages(uuid, text) to anon, authenticated;
grant execute on function public.chat_send(uuid, text, text, text, text, text, text) to anon, authenticated;

revoke all on function public.create_chat_room(text) from public, anon, authenticated;
revoke all on function public.get_chat_messages(uuid) from public, anon, authenticated;
revoke all on function public.send_customer_message(uuid, text, text, text, text, text) from public, anon, authenticated;

commit;

[executed on device: DESKTOP-2IMVUMP (ec24f41d-66ad-44ca-9268-9d61aa137e35)]