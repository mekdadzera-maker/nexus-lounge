import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(
  new URL("../../supabase/migrations/20261208090000_secure_guest_support_chat.sql", import.meta.url),
  "utf8",
);
const neverExpireMigration = await readFile(
  new URL("../../supabase/migrations/20261210130000_guest_sessions_never_expire.sql", import.meta.url),
  "utf8",
);
const cleanupMigration = await readFile(
  new URL("../../supabase/migrations/20261209120000_secure_guest_attachment_cleanup.sql", import.meta.url),
  "utf8",
);
const deferredCleanupMigration = await readFile(
  new URL("../../supabase/rollout-pending/20261210090000_secure_guest_support_chat_cleanup.sql", import.meta.url),
  "utf8",
);

const startFunction = await readFile(
  new URL("../../supabase/functions/chat-start/index.ts", import.meta.url),
  "utf8",
);
const appShell = await readFile(
  new URL("../../src/App.jsx", import.meta.url),
  "utf8",
);
const homePage = await readFile(
  new URL("../../src/pages/Home.jsx", import.meta.url),
  "utf8",
);
const guestWidget = await readFile(
  new URL("../../src/components/lounge/SupportChatWidget.jsx", import.meta.url),
  "utf8",
);
const staffWidget = await readFile(
  new URL("../../src/components/admin/SupportHub.jsx", import.meta.url),
  "utf8",
);

const vercelConfig = JSON.parse(await readFile(
  new URL("../../vercel.json", import.meta.url),
  "utf8",
));

const messageFunction = await readFile(
  new URL("../../supabase/functions/chat-message/index.ts", import.meta.url),
  "utf8",
);
const readFunction = await readFile(
  new URL("../../supabase/functions/chat-read/index.ts", import.meta.url),
  "utf8",
);
const attachmentFunction = await readFile(
  new URL("../../supabase/functions/chat-attachments/index.ts", import.meta.url),
  "utf8",
);
const attachmentValidation = await readFile(
  new URL("../../supabase/functions/_shared/attachment-validation.ts", import.meta.url),
  "utf8",
);
const guestTokenHelper = await readFile(
  new URL("../../supabase/functions/_shared/guest-token.ts", import.meta.url),
  "utf8",
);

test("destructive guest-chat cleanup remains deferred until after frontend verification", () => {
  assert.ok(deferredCleanupMigration.includes("DEFERRED PHASE 2 MIGRATION"));
  assert.ok(deferredCleanupMigration.includes("drop policy if exists \"Anyone can view chat rooms\""));
  assert.ok(deferredCleanupMigration.includes("set public = false"));
  assert.ok(deferredCleanupMigration.includes("from public, anon, authenticated"));
  assert.ok(deferredCleanupMigration.includes("drop function if exists public.chat_start(text)"));
  assert.ok(deferredCleanupMigration.includes("move this file into supabase/migrations"));
});

test("guest sessions do not expire automatically", () => {
  assert.match(neverExpireMigration, /alter column expires_at drop not null/i);
  assert.match(neverExpireMigration, /alter column expires_at drop default/i);
  assert.match(neverExpireMigration, /set expires_at = null/i);
});

test("database guest message reads and writes do not enforce session expiry", () => {
  const functionDefinitions = neverExpireMigration.slice(
    neverExpireMigration.indexOf("create or replace function public.chat_get_messages"),
  );
  assert.ok(functionDefinitions.length > 0, "the non-expiring guest RPC definitions must exist");
  assert.doesNotMatch(functionDefinitions, /expires_at/i);
});

test("chat-message hashes guest bearer tokens before rate limiting without expiry enforcement", () => {
  const lookup = messageFunction.indexOf('.eq("token_hash", await hashGuestToken(token))');
  const expiry = messageFunction.indexOf('.gt("expires_at", new Date().toISOString())');
  const limiter = messageFunction.indexOf("limiter.limit(roomId)");
  assert.ok(messageFunction.includes('import { hashGuestToken } from "../_shared/guest-token.ts";'));
  assert.notEqual(lookup, -1, "the raw bearer token must never be queried directly");
  assert.equal(expiry, -1, "guest sessions must not be rejected based on an expiry timestamp");
  assert.notEqual(limiter, -1, "message rate limiter must exist");
  assert.ok(lookup < limiter, "token hash verification must precede rate limiting");
  assert.ok(guestTokenHelper.includes('"SHA-256"'));
});

test("guest attachment actions hash bearer tokens without expiry enforcement", () => {
  assert.ok(attachmentFunction.includes('import { hashGuestToken } from "../_shared/guest-token.ts";'));
  assert.ok(attachmentFunction.includes('.eq("token_hash", await hashGuestToken(token))'));
  assert.ok(!attachmentFunction.includes('.gt("expires_at", new Date().toISOString())'));
  assert.ok(migration.includes("token_hash text not null unique"));
  assert.ok(migration.includes("create extension if not exists pgcrypto with schema extensions"));
  assert.ok(migration.includes("extensions.digest(convert_to(v_token, 'UTF8'), 'sha256')"));
  assert.ok(migration.includes("drop column token"));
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


test("all guest chat endpoints cap raw request bodies before JSON parsing", () => {
  for (const [name, source] of [
    ["chat-start", startFunction],
    ["chat-message", messageFunction],
    ["chat-read", readFunction],
    ["chat-attachments", attachmentFunction],
  ]) {
    const limit = source.indexOf("readBodyLimited(req, 8192)");
    const parse = source.indexOf("JSON.parse(rawBody)");
    assert.notEqual(limit, -1, `${name} must enforce a raw-body limit`);
    assert.notEqual(parse, -1, `${name} must parse only the bounded raw body`);
    assert.ok(limit < parse, `${name} must enforce the limit before JSON parsing`);
    assert.match(source, /totalBytes > maxBytes/, `${name} must count streamed bytes`);
    assert.match(source, /request_too_large/, `${name} must reject oversized bodies`);
  }
});


test("attachment cleanup and downloads reject unsafe room object paths", () => {
  const backslash = String.fromCharCode(92);
  assert.ok(attachmentFunction.includes("function isValidRoomObjectPath("));
  assert.ok(attachmentFunction.includes('!filename.includes("' + backslash + backslash + '")'), "backslashes must be rejected");
  assert.ok(attachmentFunction.includes('!filename.includes("..")'), "traversal markers must be rejected");
  assert.ok(attachmentFunction.includes('.replace(/\\.{2,}/g, "_")'), "uploaded filenames must not create paths rejected by the download validator");
  assert.ok(attachmentFunction.includes("if (!isValidRoomObjectPath(path, room_id))"));
  assert.ok(attachmentFunction.includes("if (!isValidRoomObjectPath(objectPath, room_id))"));
});


test("guest and staff attachments are verified against their declared MIME signature", () => {
  const helperSource = attachmentValidation;
  assert.ok(messageFunction.includes('import { hasValidAttachmentSignature } from "../_shared/attachment-validation.ts";'));
  assert.ok(attachmentFunction.includes('import { hasValidAttachmentSignature } from "../_shared/attachment-validation.ts";'));
  for (const mime of [
    "image/jpeg", "image/png", "image/webp",
    "application/pdf", "audio/webm", "audio/mp4", "audio/m4a",
  ]) {
    assert.ok(helperSource.includes(`case "${mime}":`) ||
      (mime === "audio/m4a" && helperSource.includes('case "audio/m4a":')) ||
      (mime === "audio/mp4" && helperSource.includes('case "audio/mp4":')));
  }
  assert.ok(helperSource.includes('includes("webm")'), "WebM must declare its EBML DocType");
  assert.ok(helperSource.includes('mime.split(";")[0].trim().toLowerCase()'), "MIME parameters must be normalized");
  assert.ok(helperSource.includes('if (typeof mime !== "string") return false;'), "missing MIME metadata must fail closed");
  assert.ok(messageFunction.includes('.from("chat-attachments")\n        .download(fileUrl)'));
  assert.ok(messageFunction.includes("uploadedFile.size > 10 * 1024 * 1024"));
  assert.ok(messageFunction.includes("if (!hasValidAttachmentSignature(fileBytes, fileMime))"));
  assert.ok(attachmentFunction.includes('.select("id, file_mime")'));
  assert.ok(attachmentFunction.includes('.download(objectPath)'));
  assert.ok(attachmentFunction.includes("if (!hasValidAttachmentSignature(fileBytes, attachment.file_mime))"));
  const guestSessionCheck = messageFunction.indexOf('if (!session) return json({ error: "unauthorized" }, 401);');
  const guestDownloadCheck = messageFunction.indexOf('.download(fileUrl)');
  const sendRpc = messageFunction.indexOf('admin.rpc("chat_send"');
  assert.ok(guestSessionCheck !== -1 && guestDownloadCheck > guestSessionCheck && sendRpc > guestDownloadCheck);
  const linkedMessageCheck = attachmentFunction.indexOf('.select("id, file_mime")');
  const staffDownloadCheck = attachmentFunction.indexOf('.download(objectPath)');
  const signedUrl = attachmentFunction.indexOf('.createSignedUrl(objectPath, 120)');
  assert.ok(linkedMessageCheck !== -1 && staffDownloadCheck > linkedMessageCheck && signedUrl > staffDownloadCheck);
});


test("attachment cleanup is serialized against message linking", () => {
  assert.ok(cleanupMigration.includes("chat_attachment_cleanup_requests"));
  assert.ok(cleanupMigration.includes("from public, anon, authenticated, service_role"));
  assert.ok(cleanupMigration.includes("chat_request_attachment_cleanup"));
  assert.ok(cleanupMigration.includes("pg_advisory_xact_lock"));
  assert.ok(cleanupMigration.includes("attachment cleanup already requested"));
  assert.ok(cleanupMigration.includes("on conflict (room_id, object_path) do nothing"));
  assert.ok(cleanupMigration.includes("p_staff_user_id uuid default null"));
  assert.ok(cleanupMigration.includes("role in ('Admin', 'admin', 'Staff', 'staff')"));
  assert.ok(attachmentFunction.includes('admin.rpc(\n        "chat_request_attachment_cleanup"'));
  assert.ok(attachmentFunction.includes('p_staff_user_id: rateLimitKind === "staff" ? rateLimitIdentity : null'));
  assert.ok(!attachmentFunction.includes('.select("id").eq("chat_room_id", room_id).eq("file_url", path)'), "cleanup must not rely on a racy check-then-delete");
});


test("guest message rate limit runs before attachment storage download", () => {
  const rateLimit = messageFunction.indexOf("const limiter = new Ratelimit(");
  const download = messageFunction.indexOf(".download(fileUrl)");
  const send = messageFunction.indexOf('admin.rpc("chat_send"');
  assert.ok(rateLimit !== -1 && download > rateLimit && send > download);
});


test("all support-message inserts honor attachment cleanup reservations", () => {
  assert.ok(cleanupMigration.includes("guard_chat_attachment_cleanup"));
  assert.ok(cleanupMigration.includes("before insert or update of chat_room_id, file_url"));
  assert.ok(cleanupMigration.includes("pg_advisory_xact_lock"));
  assert.ok(cleanupMigration.includes("chat_attachment_cleanup_requests"));
});


test("attachment cleanup and download verification are rate limited before storage work", () => {
  assert.ok(attachmentFunction.includes("async function enforceActionRateLimit("));
  assert.ok(attachmentFunction.includes('enforceActionRateLimit("cleanup-upload"'));
  assert.ok(attachmentFunction.includes('enforceActionRateLimit("create-download"'));
  assert.ok(attachmentFunction.includes("rate_limit_unavailable"));
  assert.ok(attachmentFunction.includes("rate_limit_exceeded"));
  const cleanupLimit = attachmentFunction.indexOf('enforceActionRateLimit("cleanup-upload"');
  const cleanupRpc = attachmentFunction.indexOf('"chat_request_attachment_cleanup"');
  const downloadLimit = attachmentFunction.indexOf('enforceActionRateLimit("create-download"');
  const downloadBytes = attachmentFunction.indexOf(".download(objectPath)");
  assert.ok(cleanupLimit !== -1 && cleanupRpc > cleanupLimit);
  assert.ok(downloadLimit !== -1 && downloadBytes > downloadLimit);
});


test("chat-start rate limits Turnstile verification attempts using keyed IP identifiers", () => {
  const attemptLimiter = startFunction.indexOf("const attemptLimiter = new Ratelimit(");
  const bodyRead = startFunction.indexOf("readBodyLimited(req, 8192)");
  const turnstile = startFunction.indexOf("https://challenges.cloudflare.com/turnstile/v0/siteverify");
  const creationLimiter = startFunction.indexOf("const limiter = new Ratelimit(", attemptLimiter + 1);
  assert.ok(attemptLimiter !== -1 && bodyRead > attemptLimiter && turnstile > bodyRead);
  assert.ok(creationLimiter > turnstile, "the stricter creation quota must remain after Turnstile verification");
  assert.ok(startFunction.includes('prefix: "nexus-lounge:guest-chat-start-attempt"'));
  assert.ok(startFunction.includes('limiter: Ratelimit.slidingWindow(30, "5 m")'));
  assert.ok(startFunction.includes('{ name: "HMAC", hash: "SHA-256" }'));
  assert.ok(startFunction.includes("hashIdentifier(clientIp, serviceRoleKey)"));
});


test("guest widget restores saved sessions synchronously before rendering the start form", () => {
  const restore = guestWidget.indexOf('const [savedSession] = useState(() => {');
  const restoredState = guestWidget.indexOf('const [started, setStarted] = useState(Boolean(savedSession));');
  const challengeEffect = guestWidget.indexOf('if (!open || started) return;');
  assert.notEqual(restore, -1, "saved session must be read during initial state setup");
  assert.ok(restoredState > restore, "started state must derive from the synchronously restored session");
  assert.ok(challengeEffect > restoredState, "Turnstile must only initialize after restored state is known");
  assert.ok(guestWidget.includes('localStorage.getItem("nexus_chat_room")'));
});

test("guest widget clears invalid chat sessions and reports rate-limit failures", () => {
  const readFlow = guestWidget.slice(guestWidget.indexOf("const loadMessages"), guestWidget.indexOf("loadRef.current = loadMessages"));
  assert.ok(readFlow.includes('status === 401'));
  assert.ok(readFlow.includes('localStorage.removeItem("nexus_chat_room")'));
  assert.ok(readFlow.includes("setSessionToken(null)"));
  assert.ok(readFlow.includes("setStarted(false)"));
  assert.ok(readFlow.includes('status === 429'));
  assert.ok(readFlow.includes('status === 503'));
});

test("guest message reads are authenticated and rate limited without expiry enforcement", () => {
  const lookup = readFunction.indexOf('.eq("token_hash", await hashGuestToken(token))');
  const expiry = readFunction.indexOf('.gt("expires_at", new Date().toISOString())');
  const limiter = readFunction.indexOf("limiter.limit(roomId)");
  const rpc = readFunction.indexOf('admin.rpc("chat_get_messages"');
  assert.ok(readFunction.includes('import { hashGuestToken } from "../_shared/guest-token.ts";'));
  assert.ok(lookup !== -1 && expiry === -1 && limiter > lookup && rpc > limiter);
  assert.ok(readFunction.includes('prefix: "nexus-lounge:guest-chat-read"'));
  assert.ok(readFunction.includes('Ratelimit.slidingWindow(30, "1 m")'));
  assert.ok(guestWidget.includes('supabase.functions.invoke("chat-read"'));
  assert.ok(!guestWidget.includes('supabase.rpc("chat_get_messages"'));
  assert.ok(guestWidget.includes("setInterval(loadMessages, 5000)"));
  assert.ok(migration.includes("grant execute on function public.chat_get_messages(uuid, text) to service_role"));
});

test("all guest token checks use a one-way hash instead of storing bearer secrets", () => {
  assert.ok(guestTokenHelper.includes("crypto.subtle.digest("));
  assert.ok(guestTokenHelper.includes('"SHA-256"'));
  assert.ok(messageFunction.includes('import { hashGuestToken } from "../_shared/guest-token.ts";'));
  assert.ok(messageFunction.includes('.eq("token_hash", await hashGuestToken(token))'));
  assert.ok(migration.includes("token_hash = encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')"));
  assert.ok(cleanupMigration.includes("token_hash = encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex')"));
  assert.ok(migration.includes("insert into public.chat_guest_sessions (room_id, token_hash)"));
});





test("guest chat responses containing tokens or signed URLs are never cached", () => {
  for (const [name, source] of [
    ["chat-start", startFunction],
    ["chat-message", messageFunction],
    ["chat-read", readFunction],
    ["chat-attachments", attachmentFunction],
  ]) {
    assert.ok(source.includes('"Cache-Control": "no-store"'), `${name} must disable response caching`);
  }
});


test("guest and staff uploads normalize MediaRecorder MIME parameters", () => {
  for (const [name, source] of [["guest", guestWidget], ["staff", staffWidget]]) {
    const uploadStart = source.indexOf("const uploadAndSend");
    const uploadEnd = source.indexOf("const onPickFile", uploadStart);
    const uploadFlow = source.slice(uploadStart, uploadEnd);
    assert.ok(uploadFlow.includes('file.type || "").split(";")[0].trim().toLowerCase()'), `${name} uploads must normalize codec parameters`);
    assert.ok(uploadFlow.includes("mime_type: mimeType"));
    assert.ok(uploadFlow.includes("contentType: mimeType"));
    assert.ok(uploadFlow.includes("file_mime: mimeType"));
  }
});


test("Vercel enforces baseline CSP protections and keeps the report-only policy", () => {
  const headers = vercelConfig.headers.find((entry) => entry.source === "/(.*)")?.headers ?? [];
  const headerValue = (name) => headers.find((header) => header.key.toLowerCase() === name.toLowerCase())?.value ?? "";
  const enforced = headerValue("Content-Security-Policy");
  const reportOnly = headerValue("Content-Security-Policy-Report-Only");
  assert.ok(enforced, "an enforcing CSP must be configured");
  assert.ok(reportOnly, "the report-only CSP must remain available during rollout");
  for (const directive of [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "worker-src 'self' blob:",
  ]) {
    assert.ok(enforced.includes(directive), `enforcing CSP must include ${directive}`);
    assert.ok(reportOnly.includes(directive), `report-only CSP must include ${directive}`);
  }
  assert.ok(enforced.includes("https://*.supabase.co"), "Supabase must remain an allowed application origin");
  const directiveTokens = (policy, name) => {
    const directive = policy.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `));
    return directive ? directive.split(/\s+/).slice(1) : [];
  };
  assert.ok(!directiveTokens(enforced, "img-src").includes("https:"), "enforced image policy must not allow every HTTPS origin");
  assert.ok(!directiveTokens(enforced, "media-src").includes("https:"), "enforced media policy must not allow every HTTPS origin");
});


test("guest support chat is mounted exactly once across the app shell and home page", () => {
  const appInstances = appShell.match(/<SupportChatWidget\\s*\\/>/g) || [];
  const homeInstances = homePage.match(/<SupportChatWidget\\s*\\/>/g) || [];
  assert.equal(appInstances.length, 1, "the global app shell must own the single chat widget instance");
  assert.equal(homeInstances.length, 0, "the home page must not mount a second chat widget");
  assert.doesNotMatch(homePage, /import SupportChatWidget from ["']@\\/components\\/lounge\\/SupportChatWidget["']/);
});
