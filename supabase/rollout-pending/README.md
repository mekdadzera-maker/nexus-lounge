# Deferred guest-support-chat cleanup

The SQL file in this folder is intentionally **not** inside `supabase/migrations`.
A normal `supabase db push` must not apply it during the initial additive rollout.

## Safe rollout order

### Staging verification

1. Use a separate **non-production Supabase project**. Apply the migrations currently in `supabase/migrations` there (Phase 1 and attachment-cleanup coordination).
2. Deploy `chat-start`, `chat-message`, `chat-read`, and `chat-attachments` to that non-production project.
3. Point Vercel Preview environment variables at that same non-production project, deploy the frontend preview, and verify guest start, polling, text messages, guest/staff uploads and downloads, expired sessions, and cleanup. Do not assume a Vercel Preview deployment is isolated: check its Supabase URL and keys first.

### Production rollout — only after staging passes and you explicitly approve

4. Apply the additive migrations in `supabase/migrations` to production while the legacy frontend is still live.
5. Deploy the four Edge Functions to production, then deploy the updated frontend.
6. Verify guest and staff chat against production. Only after that, move `20261210090000_secure_guest_support_chat_cleanup.sql` into `supabase/migrations/` and run `supabase db push`.
7. Re-run security advisors and production smoke tests.

Phase 2 removes legacy public chat policies/RPCs and makes the attachment bucket private. It is intentionally deferred because applying it before the new frontend and functions are live would interrupt chat. If no non-production Supabase project is available, stop and ask before testing against production; do not create a paid Supabase branch or change production just to complete verification.

**Do not deploy or apply migrations to production without explicit approval.**
