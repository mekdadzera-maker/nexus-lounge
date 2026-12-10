-- Disable legacy guest-chat RPCs that bypass per-room guest-token verification.
-- Current guest chat uses the chat-start/chat-read/chat-message Edge Functions.
revoke all on function public.chat_start(text) from public, anon, authenticated;
revoke all on function public.create_chat_room(text) from public, anon, authenticated;
revoke all on function public.get_chat_messages(uuid) from public, anon, authenticated;
revoke all on function public.send_customer_message(uuid, text, text, text, text, text) from public, anon, authenticated;
