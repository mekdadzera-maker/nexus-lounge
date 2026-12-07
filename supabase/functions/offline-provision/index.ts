
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: corsHeaders },
    );
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return Response.json(
        { error: "Authentication required" },
        { status: 401, headers: corsHeaders },
      );
    }

    const token = authHeader.slice(7);
    const url = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const privateKeyValue = Deno.env.get("OFFLINE_SIGNING_PRIVATE_KEY");

    if (!privateKeyValue) {
      throw new Error("Offline signing key is not configured");
    }

    const authClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: { user }, error: authError } =
      await authClient.auth.getUser(token);

    if (authError || !user) {
      return Response.json(
        { error: "Invalid session" },
        { status: 401, headers: corsHeaders },
      );
    }

    const adminClient = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: profile, error: profileError } = await adminClient
      .from("profiles")
      .select("id, email, role")
      .eq("id", user.id)
      .single();

    if (profileError || !profile) {
      return Response.json(
        { error: "Profile not found" },
        { status: 403, headers: corsHeaders },
      );
    }

    const role = String(profile.role).toLowerCase();

    if (role !== "admin" && role !== "staff") {
      return Response.json(
        { error: "Offline access is only available to Admin and Staff" },
        { status: 403, headers: corsHeaders },
      );
    }

    const body = await req.json();
    const passwordHash = body?.password_hash;

    if (
      typeof passwordHash !== "string" ||
      !passwordHash.startsWith("$argon2id$") ||
      passwordHash.length > 512
    ) {
      return Response.json(
        { error: "Invalid offline password hash" },
        { status: 400, headers: corsHeaders },
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const claims = {
      version: 1,
      sub: user.id,
      email: profile.email ?? user.email,
      role,
      password_hash: passwordHash,
      iat: now,
      exp: 0,
    };

    const payload = new TextEncoder().encode(JSON.stringify(claims));

    const privateKey = await crypto.subtle.importKey(
      "pkcs8",
      decodeBase64(privateKeyValue),
      { name: "Ed25519" },
      false,
      ["sign"],
    );

    const signature = new Uint8Array(
      await crypto.subtle.sign("Ed25519", privateKey, payload),
    );

    return Response.json(
      {
        payload: base64Url(payload),
        signature: base64Url(signature),
      },
      { headers: corsHeaders },
    );
  } catch (error) {
    console.error("Offline provisioning error:", error);
    return Response.json(
      { error: "Unable to provision offline access" },
      { status: 500, headers: corsHeaders },
    );
  }
});
