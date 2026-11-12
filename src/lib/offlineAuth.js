import Database from "@tauri-apps/plugin-sql";
import { invoke } from "@tauri-apps/api/core";
import { supabase } from "@/lib/supabaseClient";

let dbPromise;

async function getDB() {
  if (!dbPromise) {
    dbPromise = Database.load("sqlite:lounge-local.db");
  }
  return dbPromise;
}

function decodePayload(payload) {
  const base64 = payload
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded = base64.padEnd(
    Math.ceil(base64.length / 4) * 4,
    "="
  );

  const bytes = Uint8Array.from(
    atob(padded),
    (char) => char.charCodeAt(0)
  );

  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function saveOfflineCredential(signed) {
  if (!signed?.payload || !signed?.signature) {
    throw new Error("Invalid signed credential");
  }

  const claims = decodePayload(signed.payload);

  if (
    !claims.sub ||
    !claims.email ||
    !["admin", "staff"].includes(claims.role) ||
    !claims.password_hash
  ) {
    throw new Error("Credential does not contain valid account details");
  }

  const db = await getDB();
  const now = new Date().toISOString();

  await db.execute(
    `INSERT OR REPLACE INTO offline_accounts
      (user_id, email, role, password_hash, provisioned_at,
       last_verified_at, enabled, credential_payload, credential_signature)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      claims.sub,
      claims.email,
      claims.role,
      claims.password_hash,
      now,
      now,
      signed.payload,
      signed.signature,
    ]
  );
}

export async function getOfflineCredential(email) {
  const db = await getDB();

  const rows = await db.select(
    `SELECT credential_payload, credential_signature
     FROM offline_accounts
     WHERE email = ? AND enabled = 1`,
    [email.trim().toLowerCase()]
  );

  if (!rows.length) return null;

  return {
    payload: rows[0].credential_payload,
    signature: rows[0].credential_signature,
  };
}

export async function provisionCurrentAccountForOffline(password) {
  const {
    data: { session },
    error: sessionError,
  } = await supabase.auth.getSession();

  if (sessionError) throw sessionError;
  if (!session) {
    throw new Error("You must be online and logged in.");
  }

  const passwordHash = await invoke("create_password_hash", {
    password,
  });

  const { data, error } = await supabase.functions.invoke(
    "offline-provision",
    {
      body: { password_hash: passwordHash },
    }
  );

  if (error) throw error;

  if (!data?.payload || !data?.signature) {
    throw new Error("Invalid credential returned by Supabase.");
  }

  await saveOfflineCredential(data);

  return true;
}
