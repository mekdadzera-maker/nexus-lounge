import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Ratelimit } from "npm:@upstash/ratelimit@2.2.4";
import { Redis } from "npm:@upstash/redis@1.41.1";
import { hashGuestToken } from "../_shared/guest-token.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-retry-count",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });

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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const redisUrl = Deno.env.get("UPSTASH_REDIS_REST_URL");
    const redisToken = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
    if (!url || !serviceKey || !redisUrl || !redisToken) {
      console.error("chat-read is missing required server environment variables");
      return json({ error: "service_not_configured" }, 503);
    }

    const rawBody = await readBodyLimited(req, 8192);
    if (rawBody === null) return json({ error: "request_too_large" }, 413);

    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return json({ error: "invalid_request" }, 400);
    }

    const roomId = typeof body?.room_id === "string" ? body.room_id : "";
    const token = typeof body?.token === "string" ? body.token : "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(roomId) ||
        token.length < 40 || token.length > 128) {
      return json({ error: "unauthorized" }, 401);
    }

    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { data: session, error: sessionError } = await admin.from("chat_guest_sessions")
      .select("room_id")
      .eq("room_id", roomId)
      .eq("token_hash", await hashGuestToken(token))
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();
    if (sessionError) {
      console.error("Guest chat session lookup failed:", sessionError.message);
      return json({ error: "session_unavailable" }, 503);
    }
    if (!session) return json({ error: "unauthorized" }, 401);

    const limiter = new Ratelimit({
      redis: new Redis({ url: redisUrl, token: redisToken }),
      limiter: Ratelimit.slidingWindow(60, "1 m"),
      analytics: false,
      prefix: "nexus-lounge:guest-chat-read",
    });
    let result: Awaited<ReturnType<typeof limiter.limit>>;
    try {
      result = await limiter.limit(roomId);
    } catch (error) {
      console.error("Guest message read limiter unavailable:", error);
      return json({ error: "rate_limit_unavailable" }, 503);
    }
    if (!result.success) {
      const retryAfter = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
      return json({ error: "rate_limit_exceeded" }, 429, { "Retry-After": String(retryAfter) });
    }

    const { data, error } = await admin.rpc("chat_get_messages", {
      p_room: roomId,
      p_token: token,
    });
    if (error) {
      console.error("Secure guest message read failed:", error.message);
      return json({ error: "message_read_failed" }, 400);
    }
    return json({ messages: data || [] });
  } catch (error) {
    console.error("chat-read request failed:", error);
    return json({ error: "invalid_request" }, 400);
  }
});
