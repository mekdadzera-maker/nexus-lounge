-- SupportHub permits Admin and Staff accounts; keep chat access limited to those roles.
create or replace function public.is_support_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and lower(p.role) in ('admin', 'staff')
  );
$function$;

revoke all on function public.is_support_staff() from public, anon;
grant execute on function public.is_support_staff() to authenticated;

drop policy if exists "Admins can view chat rooms" on public.chat_rooms;
drop policy if exists "Admins can update chat rooms" on public.chat_rooms;
drop policy if exists "Admins can view messages" on public.support_messages;
drop policy if exists "Admins can send messages" on public.support_messages;

create policy "Support staff can view chat rooms"
on public.chat_rooms for select to authenticated
using (public.is_support_staff());

create policy "Support staff can update chat rooms"
on public.chat_rooms for update to authenticated
using (public.is_support_staff())
with check (public.is_support_staff());

create policy "Support staff can view messages"
on public.support_messages for select to authenticated
using (public.is_support_staff());

create policy "Support staff can send messages"
on public.support_messages for insert to authenticated
with check (public.is_support_staff() and sender_role = 'Staff');

-- The support UI only changes unread state and the room's latest-message preview.
revoke update on public.chat_rooms from authenticated;
grant update (is_unread_by_admin, last_message_at, last_message_preview)
on public.chat_rooms to authenticated;
