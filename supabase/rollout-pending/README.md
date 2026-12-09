# Deferred guest-support-chat cleanup

The SQL file in this folder is intentionally **not** inside `supabase/migrations`.
A normal `supabase db push` must not apply it during the initial additive rollout.

## Safe rollout order

1. Apply the migrations currently in `supabase/migrations` (Phase 1 and attachment-cleanup coordination). These are additive and keep the legacy frontend access paths intact.
2. Deploy `chat-start`, `chat-message`, `chat-read`, and `chat-attachments` Edge Functions.
3. Deploy the updated frontend to a staging/preview environment connected to a **non-production Supabase project** and verify guest start, polling, text messages, guest/staff uploads and downloads, expired sessions, and cleanup. Do not assume a Vercel Preview deployment is isolated: check its Supabase URL and keys first.
4. Only after verification, move `20261210090000_secure_guest_support_chat_cleanup.sql` into `supabase/migrations/` and run `supabase db push`.
5. Re-run the security advisors and smoke tests.

Phase 2 removes legacy public chat policies/RPCs and makes the attachment bucket private. It is intentionally deferred because applying it before the new frontend and functions are live would interrupt chat. If no non-production Supabase project is available, stop before testing against production and request explicit approval; do not create a paid Supabase branch or change production just to complete verification.

**Do not apply Phase 2 to production without explicit approval.**
