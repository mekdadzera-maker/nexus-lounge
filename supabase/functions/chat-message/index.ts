import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Ratelimit } from "npm:@upstash/ratelimit@2.2.4";
import { Redis } from "npm:@upstash/redis@1.41.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...extraHeaders },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const redisUrl = Deno.env.get("UPSTASH_REDIS_REST_URL");
    const redisToken = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
    if (!url || !serviceKey || !redisUrl || !redisToken) {
      console.error("chat-message is missing required server environment variables");
      return json({ error: "service_not_configured" }, 503);
    }

    const body = await req.json();
    const roomId = typeof body?.room_id === "string" ? body.room_id : "";
    const token = typeof body?.token === "string" ? body.token : "";
    const message = typeof body?.text === "string" ? body.text : "";
    const type = body?.type ?? "text";
    const fileUrl = body?.file_url ?? null;
    const fileName = body?.file_name ?? null;
    const fileMime = body?.file_mime ?? null;

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(roomId) ||
        token.length < 40 || token.length > 128) {
      return json({ error: "unauthorized" }, 401);
    }
    if (!message.trim() || message.length > 2000 ||
        !["text", "file", "audio"].includes(type)) {
      return json({ error: "invalid_message" }, 400);
    }

    // Validate attachment metadata before consuming the room's message quota.
    // The database RPC repeats these checks as the final authorization boundary.
    const allowedMimes = [
      "image/jpeg", "image/png", "image/webp", "application/pdf",
      "audio/webm", "audio/mp4", "audio/m4a",
    ];
    if (type === "text") {
      if (fileUrl !== null || fileName !== null || fileMime !== null) {
        return json({ error: "invalid_attachment" }, 400);
      }
    } else {
      const validPath = typeof fileUrl === "string" &&
        new RegExp(`^${roomId}/[0-9a-f-]{36}-[A-Za-z0-9._-]{0,180}import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Ratelimit } from "npm:@upstash/ratelimit@2.2.4";
import { Redis } from "npm:@upstash/redis@1.41.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...extraHeaders },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const redisUrl = Deno.env.get("UPSTASH_REDIS_REST_URL");
    const redisToken = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
    if (!url || !serviceKey || !redisUrl || !redisToken) {
      console.error("chat-message is missing required server environment variables");
      return json({ error: "service_not_configured" }, 503);
    }

    const body = await req.json();
    const roomId = typeof body?.room_id === "string" ? body.room_id : "";
    const token = typeof body?.token === "string" ? body.token : "";
    const message = typeof body?.text === "string" ? body.text : "";
    const type = body?.type ?? "text";
    const fileUrl = body?.file_url ?? null;
    const fileName = body?.file_name ?? null;
    const fileMime = body?.file_mime ?? null;

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(roomId) ||
        token.length < 40 || token.length > 128) {
      return json({ error: "unauthorized" }, 401);
    }
, "i").test(fileUrl);
      const validName = typeof fileName === "string" &&
        fileName.length > 0 && fileName.length <= 180;
      const validMime = typeof fileMime === "string" && allowedMimes.includes(fileMime);
      const validAudioMime = type !== "audio" ||
        ["audio/webm", "audio/mp4", "audio/m4a"].includes(fileMime);
      if (!validPath || !validName || !validMime || !validAudioMime) {
        return json({ error: "invalid_attachment" }, 400);
      }
    }

    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { data: session } = await admin.from("chat_guest_sessions")
      .select("room_id").eq("room_id", roomId).eq("token", token).maybeSingle();
    if (!session) return json({ error: "unauthorized" }, 401);

    // Enforce the limit server-side. The guest cannot bypass it by calling chat_send directly:
    // the migration grants that RPC only to service_role.
    const limiter = new Ratelimit({
      redis: new Redis({ url: redisUrl, token: redisToken }),
      limiter: Ratelimit.slidingWindow(10, "1 m"),
      analytics: false,
      prefix: "nexus-lounge:guest-chat-message",
    });
    let result: Awaited<ReturnType<typeof limiter.limit>>;
    try {
      result = await limiter.limit(roomId);
    } catch (error) {
      console.error("Guest message rate limiter unavailable:", error);
      return json({ error: "rate_limit_unavailable" }, 503);
    }
    if (!result.success) {
      const retryAfter = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
      return json(
        { error: "rate_limit_exceeded" },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }

    const { error } = await admin.rpc("chat_send", {
      p_room: roomId,
      p_token: token,
      p_text: message,
      p_type: type,
      p_file_url: fileUrl,
      p_file_name: fileName,
      p_file_mime: fileMime,
    });
    if (error) {
      console.error("Secure guest message insert failed:", error.message);
      return json({ error: "message_send_failed" }, 400);
    }
    return json({ ok: true });
  } catch (error) {
    console.error("chat-message request failed:", error);
    return json({ error: "invalid_request" }, 400);
  }
});
