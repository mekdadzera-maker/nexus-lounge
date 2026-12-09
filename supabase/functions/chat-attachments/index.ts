import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Ratelimit } from "npm:@upstash/ratelimit@2.2.4";
import { Redis } from "npm:@upstash/redis@1.41.1";
import { hasValidAttachmentSignature } from "../_shared/attachment-validation.ts";
import { hashGuestToken } from "../_shared/guest-token.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-retry-count",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function readBodyLimited(req: Request, maxBytes: number): Promise<string | null> {
  const contentLength = req.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    return null;
  }
  if (!req.body) return "";

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

function isValidRoomObjectPath(path: unknown, roomId: string): path is string {
  if (typeof path !== "string" || path.length > 260 || !path.startsWith(`${roomId}/`)) {
    return false;
  }
  const filename = path.slice(roomId.length + 1);
  return filename.length > 0 &&
    !filename.includes("/") &&
    !filename.includes("\\") &&
    !filename.includes("..");
}


async function enforceActionRateLimit(
  action: "cleanup-upload" | "create-download",
  kind: "guest" | "staff",
  identity: string,
): Promise<{ allowed: boolean; unavailable?: boolean; retryAfter?: number }> {
  const redisUrl = Deno.env.get("UPSTASH_REDIS_REST_URL");
  const redisToken = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
  if (!redisUrl || !redisToken) return { allowed: false, unavailable: true };

  const limits = action === "cleanup-upload"
    ? (kind === "guest" ? [10, "1 m"] as const : [30, "1 m"] as const)
    : (kind === "guest" ? [20, "1 m"] as const : [60, "1 m"] as const);
  const limiter = new Ratelimit({
    redis: new Redis({ url: redisUrl, token: redisToken }),
    limiter: Ratelimit.slidingWindow(limits[0], limits[1]),
    analytics: false,
    prefix: `nexus-lounge:chat-attachment-${action}:${kind}`,
  });

  try {
    const result = await limiter.limit(identity);
    return result.success
      ? { allowed: true }
      : { allowed: false, retryAfter: Math.max(1, Math.ceil((result.reset - Date.now()) / 1000)) };
  } catch (error) {
    console.error(`Attachment ${action} rate limiter failed:`, error);
    return { allowed: false, unavailable: true };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceKey) {
    console.error("chat-attachments is missing required Supabase environment variables");
    return json({ error: "service_not_configured" }, 503);
  }
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  try {
    // Bound the raw request before JSON parsing to avoid parsing oversized payloads.
    const rawBody = await readBodyLimited(req, 8192);
    if (rawBody === null) return json({ error: "request_too_large" }, 413);

    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    const { action, room_id, token, path, filename, mime_type, file_size } = body;
    if (typeof room_id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(room_id)) {
      return json({ error: "invalid_room" }, 400);
    }

    // Guests prove possession of the per-room secret. Staff prove their Supabase identity and role.
    let authorized = false;
    let rateLimitIdentity = "";
    let rateLimitKind: "guest" | "staff" | null = null;
    if (typeof token === "string" && token.length >= 40 && token.length <= 128) {
      const { data: room } = await admin.from("chat_guest_sessions").select("room_id")
        .eq("room_id", room_id).eq("token_hash", await hashGuestToken(token))
        .gt("expires_at", new Date().toISOString()).maybeSingle();
      authorized = !!room;
      if (authorized) {
        rateLimitIdentity = room_id;
        rateLimitKind = "guest";
      }
    }
    if (!authorized) {
      const authHeader = req.headers.get("Authorization") || "";
      if (authHeader.startsWith("Bearer ")) {
        const userClient = createClient(url, anonKey, {
          global: { headers: { Authorization: authHeader } },
          auth: { persistSession: false },
        });
        const { data: { user } } = await userClient.auth.getUser();
        if (user) {
          const { data: profile } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
          authorized = ["admin", "Admin", "staff", "Staff"].includes(profile?.role || "");
          if (authorized) {
            rateLimitIdentity = user.id;
            rateLimitKind = "staff";
          }
        }
      }
    }
    if (!authorized) return json({ error: "unauthorized" }, 401);

    const { data: roomExists } = await admin.from("chat_rooms").select("id")
      .eq("id", room_id).maybeSingle();
    if (!roomExists) return json({ error: "room_not_found" }, 404);



    if (action === "create-upload") {
      if (!Number.isSafeInteger(file_size) || file_size <= 0 || file_size > 10 * 1024 * 1024) {
        return json({ error: "file_size_not_allowed" }, 413);
      }
      if (typeof filename !== "string" || filename.trim().length === 0 || filename.length > 180 ||
          typeof mime_type !== "string" ||
          !["image/jpeg","image/png","image/webp","application/pdf","audio/webm","audio/mp4","audio/m4a"].includes(mime_type)) {
        return json({ error: "file_type_not_allowed" }, 415);
      }
    // Upload authorization is rate-limited independently from downloads.
    // Guest limits are per room; staff limits are per authenticated user.
      const redisUrl = Deno.env.get("UPSTASH_REDIS_REST_URL");
      const redisToken = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
      if (!redisUrl || !redisToken || !rateLimitKind || !rateLimitIdentity) {
        console.error("Attachment upload rate limiter is not configured");
        return json({ error: "rate_limit_unavailable" }, 503);
      }

      const limiter = new Ratelimit({
        redis: new Redis({ url: redisUrl, token: redisToken }),
        limiter: rateLimitKind === "guest"
          ? Ratelimit.slidingWindow(5, "15 m")
          : Ratelimit.slidingWindow(30, "15 m"),
        analytics: false,
        prefix: `nexus-lounge:chat-attachment-upload:${rateLimitKind}`,
      });

      let limitResult: Awaited<ReturnType<typeof limiter.limit>>;
      try {
        limitResult = await limiter.limit(rateLimitIdentity);
      } catch (error) {
        console.error("Attachment upload rate limiter failed:", error);
        return json({ error: "rate_limit_unavailable" }, 503);
      }
      if (!limitResult.success) {
        const retryAfter = Math.max(1, Math.ceil((limitResult.reset - Date.now()) / 1000));
        return new Response(JSON.stringify({ error: "rate_limit_exceeded" }), {
          status: 429,
          headers: {
            ...cors,
            "Content-Type": "application/json",
            "Retry-After": String(retryAfter),
          },
        });
      }

      const safeName = filename.trim().replace(/[^a-zA-Z0-9._-]/g, "_") || "attachment";
      const objectPath = `${room_id}/${crypto.randomUUID()}-${safeName}`;
      const { data, error } = await admin.storage.from("chat-attachments")
        .createSignedUploadUrl(objectPath, { upsert: false });
      if (error) return json({ error: error.message }, 400);
      return json({ path: objectPath, signed_url: data.signedUrl, token: data.token });
    }

    if (action === "cleanup-upload") {
      if (!isValidRoomObjectPath(path, room_id)) {
        return json({ error: "invalid_path" }, 400);
      }

      if (!rateLimitKind || !rateLimitIdentity) {
        return json({ error: "unauthorized" }, 401);
      }
      const cleanupLimit = await enforceActionRateLimit("cleanup-upload", rateLimitKind, rateLimitIdentity);
      if (cleanupLimit.unavailable) return json({ error: "rate_limit_unavailable" }, 503);
      if (!cleanupLimit.allowed) {
        return new Response(JSON.stringify({ error: "rate_limit_exceeded" }), {
          status: 429,
          headers: { ...cors, "Content-Type": "application/json", "Retry-After": String(cleanupLimit.retryAfter) },
        });
      }
      // Guest tokens and authenticated staff identities are verified by the
      // database RPC before it atomically reserves this path for deletion.
      const { data: cleanupAllowed, error: cleanupCheckError } = await admin.rpc(
        "chat_request_attachment_cleanup",
        {
          p_room: room_id,
          p_token: rateLimitKind === "guest" ? token : null,
          p_path: path,
          p_staff_user_id: rateLimitKind === "staff" ? rateLimitIdentity : null,
        },
      );
      if (cleanupCheckError) {
        console.error("Unable to reserve attachment cleanup:", cleanupCheckError.message);
        return json({ error: "cleanup_unavailable" }, 503);
      }
      if (!cleanupAllowed) return json({ error: "attachment_already_linked" }, 409);

      const { error: removeError } = await admin.storage.from("chat-attachments").remove([path]);
      if (removeError) {
        console.error("Unable to remove orphan chat attachment:", removeError);
        return json({ error: "cleanup_failed" }, 500);
      }
      return json({ success: true });
    }

    if (action === "create-download") {
      if (typeof path !== "string" || path.length > 500) {
        return json({ error: "invalid_path" }, 400);
      }
      // Support the one existing public-URL format during the frontend transition.
      // Phase 2 converts this database value to a bucket-relative path.
      const legacyPrefix = `${url}/storage/v1/object/public/chat-attachments/`;
      const objectPath = path.startsWith(legacyPrefix) ? path.slice(legacyPrefix.length) : path;
      if (!isValidRoomObjectPath(objectPath, room_id)) {
        return json({ error: "invalid_path" }, 400);
      }
      if (!rateLimitKind || !rateLimitIdentity) return json({ error: "unauthorized" }, 401);
      const downloadLimit = await enforceActionRateLimit("create-download", rateLimitKind, rateLimitIdentity);
      if (downloadLimit.unavailable) return json({ error: "rate_limit_unavailable" }, 503);
      if (!downloadLimit.allowed) {
        return new Response(JSON.stringify({ error: "rate_limit_exceeded" }), {
          status: 429,
          headers: { ...cors, "Content-Type": "application/json", "Retry-After": String(downloadLimit.retryAfter) },
        });
      }
      // Only sign objects actually referenced by a message in this room.
      const { data: attachment, error: attachmentError } = await admin.from("support_messages")
        .select("id, file_mime").eq("chat_room_id", room_id).eq("file_url", path).maybeSingle();
      if (attachmentError) {
        console.error("Unable to verify chat attachment metadata:", attachmentError);
        return json({ error: "attachment_unavailable" }, 503);
      }
      if (!attachment) return json({ error: "attachment_not_found" }, 404);

      // Verify the stored bytes as a final guard for both guest and staff uploads.
      const { data: file, error: fileError } = await admin.storage.from("chat-attachments").download(objectPath);
      if (fileError || !file || file.size === 0 || file.size > 10 * 1024 * 1024) {
        console.error("Unable to verify chat attachment bytes:", fileError?.message);
        return json({ error: "attachment_unavailable" }, 404);
      }
      const fileBytes = new Uint8Array(await file.arrayBuffer());
      if (!hasValidAttachmentSignature(fileBytes, attachment.file_mime)) {
        console.warn("Blocked chat attachment with invalid content signature:", objectPath);
        return json({ error: "attachment_invalid" }, 415);
      }

      const { data, error } = await admin.storage.from("chat-attachments").createSignedUrl(objectPath, 120);
      if (error) return json({ error: error.message }, 404);
      return json({ signed_url: data.signedUrl, expires_in: 120 });
    }
    return json({ error: "invalid_action" }, 400);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
});
