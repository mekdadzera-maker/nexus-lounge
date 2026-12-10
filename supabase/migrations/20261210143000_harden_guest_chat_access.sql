-- Restrict guest-support data to trusted Edge Functions and authorized staff.
drop policy if exists "Anyone can view chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can create chat rooms" on public.chat_rooms;
drop policy if exists "Anyone can view messages" on public.support_messages;
drop policy if exists "Anyone can send messages" on public.support_messages;

revoke all on table public.chat_rooms from anon, authenticated;
revoke all on table public.support_messages from anon, authenticated;
grant select, update on table public.chat_rooms to authenticated;
grant select, insert on table public.support_messages to authenticated;

revoke all on function public.chat_get_messages(uuid) from public, anon, authenticated;
revoke all on function public.chat_send(uuid, text, text, text, text, text) from public, anon, authenticated;

drop policy if exists "Anyone can upload chat attachments" on storage.objects;
drop policy if exists "Anyone can view chat attachments" on storage.objects;
update storage.buckets set public = false where id = 'chat-attachments';
