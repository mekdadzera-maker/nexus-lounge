import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const turnstileSecret = Deno.env.get("TURNSTILE_SECRET_KEY");
    const expectedHostname = Deno.env.get("TURNSTILE_EXPECTED_HOSTNAME");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!turnstileSecret || !expectedHostname || !supabaseUrl || !serviceRoleKey) {
      console.error("chat-start is missing required server environment variables");
      return json({ error: "service_not_configured" }, 503);
    }

    const body = await req.json();
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const turnstileToken = typeof body?.turnstile_token === "string"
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
