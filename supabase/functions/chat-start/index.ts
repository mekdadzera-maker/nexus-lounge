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
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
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

function getClientIp(req: Request): string | null {
  // Supabase's hosted function endpoint is served through Cloudflare.
  // Do not fall back to x-forwarded-for: callers can supply spoofed entries.
  const ip = req.headers.get("cf-connecting-ip")?.trim();
  if (!ip || ip.length > 64 || /[\s,]/.test(ip)) return null;
  return ip;
}

async function hashIdentifier(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const turnstileSecret = Deno.env.get("TURNSTILE_SECRET_KEY");
    const expectedHostname = Deno.env.get("TURNSTILE_EXPECTED_HOSTNAME");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const upstashUrl = Deno.env.get("UPSTASH_REDIS_REST_URL");
    const upstashToken = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
    if (!turnstileSecret || !expectedHostname || !supabaseUrl || !serviceRoleKey || !upstashUrl || !upstashToken) {
      console.error("chat-start is missing required server environment variables");
      return json({ error: "service_not_configured" }, 503);
    }

    // Apply a coarse per-IP attempt limit before contacting Turnstile. This
    // protects the verification endpoint from repeated invalid-token requests.
    const clientIp = getClientIp(req);
    if (!clientIp) {
      console.error("chat-start request did not include a usable Cloudflare client IP");
      return json({ error: "client_ip_unavailable" }, 503);
    }
    const redis = new Redis({ url: upstashUrl, token: upstashToken });
    const attemptLimiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(30, "5 m"),
      analytics: false,
      prefix: "nexus-lounge:guest-chat-start-attempt",
    });
    let attemptLimit: Awaited<ReturnType<typeof attemptLimiter.limit>>;
    try {
      attemptLimit = await attemptLimiter.limit(await hashIdentifier(clientIp, serviceRoleKey));
    } catch (error) {
      console.error("Guest chat attempt limiter unavailable:", error);
      return json({ error: "rate_limit_unavailable" }, 503);
    }
    if (!attemptLimit.success) {
      const retryAfter = Math.max(1, Math.ceil((attemptLimit.reset - Date.now()) / 1000));
      return json({ error: "rate_limit_exceeded" }, 429, { "Retry-After": String(retryAfter) });
    }

    // Bound the raw request before JSON parsing to avoid parsing oversized payloads.
    const rawBody = await readBodyLimited(req, 8192);
    if (rawBody === null) return json({ error: "request_too_large" }, 413);

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    const body = parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)
      ? parsedBody as Record<string, unknown>
      : {};

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const turnstileToken = typeof body.turnstile_token === "string"
      ? body.turnstile_token
      : "";

    if (!name || name.length > 60) return json({ error: "invalid_name" }, 400);
    if (!turnstileToken || turnstileToken.length > 2048) {
      return json({ error: "challenge_required" }, 400);
    }



    // Verify the one-time challenge server-side. Do not trust client-side success.
    const verifyBody = new URLSearchParams({
      secret: turnstileSecret,
      response: turnstileToken,
    });
    const verifyResponse = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body: verifyBody },
    );
    if (!verifyResponse.ok) {
      console.error("Turnstile verification endpoint returned", verifyResponse.status);
      return json({ error: "challenge_verification_unavailable" }, 503);
    }

    const verification = await verifyResponse.json();
    if (verification?.success !== true ||
        verification?.hostname !== expectedHostname ||
        verification?.action !== "guest_chat_start") {
      return json({ error: "challenge_failed" }, 403);
    }

    // Apply the stricter creation quota only after a valid Turnstile challenge.
    // Five guest-chat creations per IP per 15-minute sliding window.
    const limiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(5, "15 m"),
      analytics: false,
      prefix: "nexus-lounge:guest-chat-start",
    });
    let rateLimit: Awaited<ReturnType<typeof limiter.limit>>;
    try {
      rateLimit = await limiter.limit(await hashIdentifier(clientIp, serviceRoleKey));
    } catch (error) {
      console.error("Guest chat rate limiter unavailable:", error);
      return json({ error: "rate_limit_unavailable" }, 503);
    }
    if (!rateLimit.success) {
      const retryAfter = Math.max(1, Math.ceil((rateLimit.reset - Date.now()) / 1000));
      return json(
        { error: "rate_limit_exceeded" },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false },
    });
    const { data, error } = await admin.rpc("chat_start_secure", { p_name: name });
    if (error) {
      console.error("Secure guest chat creation failed:", error.message);
      return json({ error: "chat_start_failed" }, 500);
    }
    if (!data?.room_id || !data?.token) {
      console.error("Secure guest chat RPC returned an invalid response");
      return json({ error: "invalid_chat_session" }, 500);
    }

    return json({ room_id: data.room_id, token: data.token });
  } catch (error) {
    console.error("chat-start request failed:", error);
    return json({ error: "invalid_request" }, 400);
  }
});
