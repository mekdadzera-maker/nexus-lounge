import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Ratelimit } from "npm:@upstash/ratelimit@2.2.4";
import { Redis } from "npm:@upstash/redis@1.41.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-retry-count",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", ...extraHeaders },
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

function hasValidFileSignature(bytes: Uint8Array, mime: string): boolean {
  const startsWith = (...signature: number[]) =>
    signature.every((value, index) => bytes[index] === value);

  switch (mime) {
    case "image/jpeg":
      return startsWith(0xff, 0xd8, 0xff);
    case "image/png":
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/webp":
      return bytes.length >= 12 &&
        startsWith(0x52, 0x49, 0x46, 0x46) &&
        bytes[8] === 0x57 && bytes[9] === 0x45 &&
        bytes[10] === 0x42 && bytes[11] === 0x50;
    case "application/pdf":
      return startsWith(0x25, 0x50, 0x44, 0x46, 0x2d);
    case "audio/webm":
      return startsWith(0x1a, 0x45, 0xdf, 0xa3);
    case "audio/mp4":
    case "audio/m4a":
      return bytes.length >= 12 &&
        bytes[4] === 0x66 && bytes[5] === 0x74 &&
        bytes[6] === 0x79 && bytes[7] === 0x70;
    default:
      return false;
  }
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
      console.error("chat-message is missing required server environment variables");
      return json({ error: "service_not_configured" }, 503);
    }

    // Bound the raw request before JSON parsing to avoid parsing oversized payloads.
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
        new RegExp(`^${roomId}/[0-9a-f-]{36}-[A-Za-z0-9._-]{0,180}$`, "i").test(fileUrl);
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
      .select("room_id").eq("room_id", roomId).eq("token", token)
      .gt("expires_at", new Date().toISOString()).maybeSingle();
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


    if (type !== "text") {
      const { data: uploadedFile, error: downloadError } = await admin.storage
        .from("chat-attachments")
        .download(fileUrl);
      if (downloadError || !uploadedFile) {
        console.error("Unable to verify uploaded attachment:", downloadError?.message);
        return json({ error: "invalid_attachment" }, 400);
      }
      if (uploadedFile.size === 0 || uploadedFile.size > 10 * 1024 * 1024) {
        return json({ error: "invalid_attachment" }, 400);
      }
      const fileBytes = new Uint8Array(await uploadedFile.arrayBuffer());
      if (!hasValidFileSignature(fileBytes, fileMime)) {
        return json({ error: "invalid_attachment" }, 400);
      }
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
