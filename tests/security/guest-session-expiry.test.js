import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(
  new URL("../../supabase/migrations/20261208090000_secure_guest_support_chat.sql", import.meta.url),
  "utf8",
);
const messageFunction = await readFile(
  new URL("../../supabase/functions/chat-message/index.ts", import.meta.url),
  "utf8",
);
const attachmentFunction = await readFile(
  new URL("../../supabase/functions/chat-attachments/index.ts", import.meta.url),
  "utf8",
);

test("guest sessions receive a 30-day expiry, including existing tables", () => {
  assert.match(migration, /expires_at timestamptz not null default \(now\(\) \+ interval '30 days'\)/i);
  assert.match(migration, /add column if not exists expires_at timestamptz/i);
});

test("database guest message reads and writes reject expired sessions", () => {
  const expiryChecks = migration.match(/expires_at\s*>\s*pg_catalog\.now\(\)/gi) ?? [];
  assert.equal(expiryChecks.length, 2, "both chat_get_messages and chat_send must enforce expiry");
});

test("chat-message rejects expired guest tokens before rate limiting", () => {
  const lookup = messageFunction.indexOf('.gt("expires_at", new Date().toISOString())');
  const limiter = messageFunction.indexOf("limiter.limit(roomId)");
  assert.notEqual(lookup, -1, "expiry filter must exist in the session lookup");
  assert.notEqual(limiter, -1, "message rate limiter must exist");
  assert.ok(lookup < limiter, "expired sessions must be rejected before consuming quota");
});

test("guest attachment actions reject expired tokens", () => {
  assert.match(
    attachmentFunction,
    /\.eq\("token", token\)\s*\.gt\("expires_at", new Date\(\)\.toISOString\(\)\)/,
  );
});

test("guest session secrets are isolated from public and authenticated roles", () => {
  assert.match(
    migration,
    /revoke all on table public\.chat_guest_sessions from public, anon, authenticated/i,
  );
  assert.match(
    migration,
    /grant select on table public\.chat_guest_sessions to service_role/i,
  );
});
